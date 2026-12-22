/**
 * The fleet panel's own rollout cycle: compose, approve, run, re-approve.
 *
 * The panel used to hand its draft to the chat and wait for a model to raise
 * the approval card. It does that no more: the panel raises the card itself,
 * on the same `PlanApprovalCard` the chat uses, and the answer is applied by
 * the same `applyPlanAnswer` — which is what issues the one-shot grants. A
 * release composed in the panel is therefore granted by the same engine and
 * walked by the same scheduler as one the model composed in chat. The only
 * difference is who raised the card.
 *
 * What the panel does NOT get is a shortcut past the policy: the calls the
 * scheduler replays carry the grant the approval issued, and the engine spends
 * it exactly as it does for the chat. The panel's authority is the card the
 * operator answered, not the fact that the panel asked.
 *
 * The panel's plan lives in its own store under its own session key
 * (`fleet-panel-<planId>`), so it never collides with a chat's plan and never
 * masquerades as one in the chat's history. Its card is raised with the
 * `fleet-panel` interaction source, and the chat's transcript renders the
 * `huntian` source only — so a panel approval shows up in the panel and
 * nowhere else.
 */

import { useSyncExternalStore } from 'react';

import type { HuntianBridge } from '../../infrastructure/ai/agentBridge';
import { generateId, getHuntianBridge } from '../../infrastructure/ai/aiChatStreamingSupport';
import { createFleetSessions } from '../../infrastructure/ai/harness/fleet/sessionRegistry';
import {
  getFleetRolloutRegistry,
  type FleetRolloutRegistry,
} from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';
import { getGlobalAuditLog, type AuditSink } from '../../infrastructure/ai/harness/policy/auditLog';
import {
  applyPlanAnswer,
  buildPlanApprovalRequest,
  type PlanApprovalEvent,
} from '../../infrastructure/ai/harness/policy/planApproval';
import {
  OpsPlanStore,
  sharedPlanGrantStore,
  type OpsPlan,
} from '../../infrastructure/ai/harness/policy/planStore';
import {
  createFleetSessionScope,
  type FleetSessionScope,
} from '../../infrastructure/ai/harness/orchestration/fleetScope';
import {
  createPanelPlanRunner,
  type PanelPlanRunnerOptions,
} from '../../infrastructure/ai/harness/orchestration/panelRunner';
import { executeFleetPlan } from '../../infrastructure/ai/harness/orchestration/planExecution';
import { getPlanRecovery, preparePlanReview, type PlanRecovery } from '../../infrastructure/ai/harness/orchestration/planRecovery';
import { inspectUnknownStep, type InspectionEvidence } from '../../infrastructure/ai/harness/orchestration/planInspection';
import { recheckBatch } from '../../infrastructure/ai/harness/orchestration/planRecheck';
import type { RolloutGateRequest } from '../../infrastructure/ai/harness/orchestration/waveScheduler';
import type { ToolRunner } from '../../infrastructure/ai/harness/turnDrivers/policyOps/toolExecutor';
import {
  requestInteraction as defaultRequestInteraction,
  resolveInteraction,
} from '../../infrastructure/ai/shared/interaction/gate';
import type {
  InteractionRequest,
  PlanStepView,
  StepDecision,
} from '../../infrastructure/ai/shared/interaction/types';
import { buildFleetRolloutPlan, type FleetRolloutDraft } from './fleetRolloutDraft';

/**
 * Where the panel's release is.
 *
 * `awaiting-approval` covers both "a card is on screen" and "the card was
 * deferred or timed out" — the difference is whether `request` is set.
 */
export type FleetPanelRolloutPhase =
  | 'idle'
  | 'awaiting-approval'
  | 'running'
  | 'succeeded'
  | 'failed'
  | 'rejected'
  | 'aborted';

export interface FleetPanelRolloutState {
  phase: FleetPanelRolloutPhase;
  /** The plan the panel is running, if any. */
  planId: string | null;
  /** The card the operator has to answer, when one is pending. */
  request: InteractionRequest | null;
  /** The harness's own words about why the run stopped, when it stopped badly. */
  error: string | null;
  /** Draft-validation codes, which the panel renders through i18n. */
  errorCodes: string[];
  /** True when the last run left steps that can be approved again. */
  resumable: boolean;
  recovery?: PlanRecovery['kind'];
  canInspect?: boolean;
  inspection?: InspectionEvidence[];
}

/** The words the health gate card carries. */
export interface FleetPanelGateLabels {
  title: string;
  why: string;
  options: InteractionRequest['options'];
}

export interface FleetPanelRolloutDeps {
  inspectTitle?: string;
  probeTitle?: string;
  /** The machines the release is aimed at, resolved against the vault. */
  targets: readonly FleetTarget[];
  /** Injected in tests; the app reads the global bridge. */
  bridge?: HuntianBridge;
  /** Injected in tests. */
  requestInteraction?: typeof defaultRequestInteraction;
  /** Injected in tests. */
  registry?: FleetRolloutRegistry;
  /** Injected in tests; the app reads the global audit log. */
  audit?: AuditSink;
  /** Builds the runner the frozen invocations replay through. */
  createRunner?: (options: PanelPlanRunnerOptions) => Promise<ToolRunner>;
  /** Builds the session scope the rollout reaches its machines through. */
  createScope?: (signal: AbortSignal) => FleetSessionScope;
  /** Localized words for the health gate the operator has to answer. */
  gateLabels?: (request: RolloutGateRequest) => FleetPanelGateLabels;
  /** Approval rounds before the panel stops re-raising the card. */
  maxApprovalRounds?: number;
}

/** Approval rounds before the panel gives up waiting for a decision. */
const MAX_APPROVAL_ROUNDS = 3;

const IDLE_STATE: FleetPanelRolloutState = {
  phase: 'idle',
  planId: null,
  request: null,
  error: null,
  errorCodes: [],
  resumable: false,
};

let state: FleetPanelRolloutState = IDLE_STATE;
const listeners = new Set<() => void>();

/**
 * The panel's own plan store.
 *
 * A chat's plan lives in the global store under the chat's session id; the
 * panel's plan lives here under `fleet-panel-<planId>`. Neither can see the
 * other, so a panel release never displaces a chat's plan.
 */
const store = new OpsPlanStore();

/** The run in flight, so it can be stopped. */
let active: { planId: string; abort: AbortController } | undefined;
/** The collaborators of the last release, so a re-approval can reuse them. */
let lastDeps: FleetPanelRolloutDeps | undefined;
/** Every card needs an id of its own: a re-used id resolves from the mirror. */
let interactionCounter = 0;
let runCounter = 0;

function publish(next: FleetPanelRolloutState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function getFleetPanelRolloutState(): FleetPanelRolloutState {
  return state;
}

export function subscribeFleetPanelRollout(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useFleetPanelRollout(): FleetPanelRolloutState {
  return useSyncExternalStore(
    subscribeFleetPanelRollout,
    getFleetPanelRolloutState,
    getFleetPanelRolloutState,
  );
}

/** The plan the panel is working on, if it still has one. */
function currentPlan(): OpsPlan | undefined {
  return state.planId ? store.getById(state.planId) : undefined;
}

/**
 * True when the plan can be approved again.
 *
 * A release that was rolled back cannot: resuming it would re-run the change
 * that failed. A release that finished, was rejected or was aborted cannot
 * either. What can be re-armed is a release that paused after a step failure,
 * and one whose approval was deferred.
 */
function isResumable(plan: OpsPlan | undefined): boolean {
  if (!plan || plan.steps.some(step => step.status === 'running') || getPlanRecovery(plan)?.kind === 'unknown') return false;
  if (plan.status === 'rolling_back' || plan.status === 'rolled_back') return false;
  if (plan.status === 'completed' || plan.status === 'rejected' || plan.status === 'aborted') return false;
  return plan.steps.some(step => step.status !== 'done' && step.status !== 'rejected');
}

/** The harness's own wording for the gate, used when the panel has no locale. */
function defaultGateLabels(request: RolloutGateRequest): FleetPanelGateLabels {
  return {
    title: `Release the next batch of "${request.title}"?`,
    why: `Batch ${request.batch + 1} finished on ${request.hosts.length === 0
      ? 'no host'
      : request.hosts.join(', ')}. The rollout health gate is set to ask you before continuing.`,
    options: [
      { value: 'continue', label: 'Continue the rollout' },
      { value: 'halt', label: 'Stop here', description: 'The remaining hosts are not touched.' },
    ],
  };
}

/**
 * Answers a card the panel raised.
 *
 * The panel's cards live in the same gate as the chat's, so answering one goes
 * through the same registry — and a stale click is a no-op there, exactly as it
 * is in a chat.
 */
export function answerFleetPanelInteraction(
  interactionId: string,
  payload: {
    value?: unknown;
    decisions?: Record<string, StepDecision>;
    edits?: Record<string, Partial<PlanStepView>>;
    note?: string;
  },
): void {
  resolveInteraction({
    interactionId,
    status: 'answered',
    ...(payload.value !== undefined ? { value: payload.value } : {}),
    ...(payload.decisions ? { decisions: payload.decisions } : {}),
    ...(payload.edits ? { edits: payload.edits } : {}),
    ...(payload.note ? { note: payload.note } : {}),
    answeredAt: Date.now(),
  });
}

/** Skips or defers a card the panel raised. */
export function skipFleetPanelInteraction(
  interactionId: string,
  status: 'skipped' | 'deferred',
): void {
  resolveInteraction({ interactionId, status, answeredAt: Date.now() });
}

/**
 * The approval cycle, then the run.
 *
 * The card is re-raised while the answer leaves the plan `awaiting_approval`
 * — an edited step goes back to pending and has to be approved again. The
 * rounds are bounded so an edit loop cannot pin the panel forever.
 */
async function approveAndRun(
  plan: OpsPlan,
  chatSessionId: string,
  deps: FleetPanelRolloutDeps,
): Promise<void> {
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  const maxRounds = deps.maxApprovalRounds ?? MAX_APPROVAL_ROUNDS;
  const audit = deps.audit ?? getGlobalAuditLog();

  for (let round = 0; round < maxRounds; round += 1) {
    const current = store.getById(plan.id);
    if (!current) return;
    const request = buildPlanApprovalRequest(current, {
      source: 'fleet-panel',
      interactionId: `fleet-panel-approval_${plan.id}_${++interactionCounter}`,
    });
    publish({
      phase: 'awaiting-approval',
      planId: plan.id,
      request,
      error: null,
      errorCodes: [],
      resumable: false,
    });
    const answer = await requestInteraction(request);
    if (currentPlan() !== current) return;
    if (answer.interactionId !== request.interactionId) {
      publish({ ...state, request: null, resumable: true });
      return;
    }
    publish({
      phase: 'awaiting-approval',
      planId: plan.id,
      request: null,
      error: null,
      errorCodes: [],
      resumable: false,
    });
    const outcome = await applyPlanAnswer(plan.id, answer, {
      planStore: store,
      grants: sharedPlanGrantStore,
      ...(audit
        ? {
          onEvent: (event: PlanApprovalEvent) => {
            if (event.type === 'approval') {
              audit.record(chatSessionId, {
                kind: 'approval',
                planId: event.planId,
                ...(event.stepId ? { stepId: event.stepId } : {}),
                ...(event.decision ? { status: event.decision } : {}),
                message: `Plan approval decision: ${event.decision ?? 'none'}`,
              });
            } else {
              audit.record(chatSessionId, {
                kind: 'plan',
                planId: event.planId,
                ...(event.status ? { status: event.status } : {}),
                ...(event.summary ? { message: event.summary } : {}),
              });
            }
          },
        }
        : {}),
    });
    if (outcome.status !== 'answered') {
      // Deferred, skipped or timed out: the plan stays awaiting approval and
      // the operator can raise the card again.
      publish({
        phase: 'awaiting-approval',
        planId: plan.id,
        request: null,
        error: null,
        errorCodes: [],
        resumable: true,
      });
      return;
    }
    const after = store.getById(plan.id);
    if (!after) return;
    if (after.status !== 'awaiting_approval') break;
  }

  const final = store.getById(plan.id);
  if (!final) return;
  if (final.status === 'rejected' || final.status === 'aborted') {
    sharedPlanGrantStore.revokePlan(plan.id);
    publish({
      phase: final.status,
      planId: plan.id,
      request: null,
      error: null,
      errorCodes: [],
      resumable: false,
    });
    return;
  }
  if (final.status !== 'approved') {
    publish({
      phase: 'awaiting-approval',
      planId: plan.id,
      request: null,
      error: null,
      errorCodes: [],
      resumable: true,
    });
    return;
  }

  await runApprovedPlan(final, chatSessionId, deps);
}

/** Runs an approved plan through the panel's own runner. */
async function runApprovedPlan(
  plan: OpsPlan,
  chatSessionId: string,
  deps: FleetPanelRolloutDeps,
): Promise<void> {
  const recovery = getPlanRecovery(plan);
  const audit = deps.audit ?? getGlobalAuditLog();
  const bridge = deps.bridge ?? getHuntianBridge();
  if (!bridge) {
    publish({
      phase: 'failed',
      planId: plan.id,
      request: null,
      error: 'The application bridge is not available.',
      errorCodes: [],
      resumable: true,
    });
    return;
  }

  const abort = new AbortController();
  active = { planId: plan.id, abort };
  const turnId = `fleet-panel-${plan.id}`;
  runCounter += 1;
  let scope: FleetSessionScope | undefined;
  const execution = async () => {
    publish({ phase: 'running', planId: plan.id, request: null, error: null, errorCodes: [], resumable: false });
    const sessions = deps.createScope?.(abort.signal) ?? createFleetSessionScope({
      openSessions: () => [], pool: () => createFleetSessions(), signal: abort.signal,
    });
    scope = sessions;
    const runner = await (deps.createRunner ?? createPanelPlanRunner)({
      bridge, chatSessionId, turnId, sessions: () => sessions.sessions(), signal: abort.signal,
      planStore: store, ...(audit ? { audit } : {}),
    });
    return {
      runner, chatSessionId, turnId, permissionMode: 'confirm' as const, signal: abort.signal,
      registry: deps.registry ?? getFleetRolloutRegistry(), ...(audit ? { audit, auditTurnId: turnId } : {}),
      resolveSession: (host: string) => sessions.resolve(host),
      requestGateApproval: (request: RolloutGateRequest) => askGate(request, chatSessionId, turnId, deps),
      releaseSessions: () => sessions.releaseAll(),
    };
  };
  try {
    if (recovery) {
      const check = {
        plan, store, execution, audit,
        approval: { source: 'fleet-panel' as const, turnId },
        canProceed: () => !abort.signal.aborted && currentPlan() === plan,
        request: async (request: InteractionRequest) => {
          publish({ phase: 'awaiting-approval', planId: plan.id, request, error: null, errorCodes: [], resumable: false });
          return (deps.requestInteraction ?? defaultRequestInteraction)(request);
        },
      };
      if (recovery.kind === 'unknown') {
        const inspection = await inspectUnknownStep({ ...check, recovery, title: deps.inspectTitle });
        if (currentPlan() === plan) publish({
          phase: 'failed', request: null, planId: plan.id, error: null, errorCodes: [], resumable: false,
          recovery: 'unknown', canInspect: !!recovery.inspection, inspection,
        });
        return;
      }
      const result = await recheckBatch({ ...check, recovery, title: deps.probeTitle });
      publish({ phase: result.passed ? 'awaiting-approval' : 'failed', planId: plan.id,
        request: null, error: result.passed ? null : result.summary, errorCodes: [], resumable: true,
        ...(result.passed ? {} : { recovery: 'verify' as const }),
      });
      return;
    }
    const { result } = await executeFleetPlan(plan, { ...await execution(), store });
    const updated = store.getById(plan.id);
    const paused = updated ? getPlanRecovery(updated) : undefined;
    const clean = result.status === 'completed' && result.degraded.length === 0;
    publish({
      phase: clean ? 'succeeded' : 'failed',
      planId: plan.id,
      request: null,
      error: clean ? null : result.summary,
      errorCodes: [],
      resumable: !clean && isResumable(updated),
      recovery: paused?.kind,
      canInspect: result.status === 'paused' && paused?.kind === 'unknown' && !!paused.inspection,
    });
  } catch (error) {
    publish({
      phase: abort.signal.aborted ? 'aborted' : 'failed',
      planId: plan.id,
      request: null,
      error: error instanceof Error ? error.message : String(error),
      errorCodes: [],
      resumable: isResumable(store.getById(plan.id)),
    });
  } finally {
    active = undefined;
    await scope?.releaseAll();
  }
}

/**
 * The health gate the operator has to answer between batches.
 *
 * It is the same `select` card the chat raises, with the panel's own source
 * so it lands in the panel. Anything that is not an explicit "continue" holds
 * the fleet back: a timeout, a cancelled card or a typed-in answer all mean
 * the rollout stops where it is.
 */
async function askGate(
  request: RolloutGateRequest,
  chatSessionId: string,
  turnId: string,
  deps: FleetPanelRolloutDeps,
): Promise<boolean> {
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  const labels = deps.gateLabels?.(request) ?? defaultGateLabels(request);
  const gateRequest: InteractionRequest = {
    interactionId: `fleet-panel-gate_${request.planId}_${runCounter}_${request.stepId}_b${request.batch}`,
    kind: 'select',
    source: 'fleet-panel',
    backend: 'policy-ops',
    chatSessionId,
    turnId,
    title: labels.title,
    description: request.outcomes.join('\n'),
    why: labels.why,
    options: labels.options,
    persistence: 'session',
    allowDefer: false,
  };
  publish({ ...state, request: gateRequest });
  const answer = await requestInteraction(gateRequest);
  publish({ ...state, request: null });
  if (answer.status !== 'answered') return false;
  return answer.value === 'continue';
}

/**
 * Composes a release and takes it through approval and execution.
 *
 * The plan is built here, not in the panel: the panel hands over the draft and
 * the machines it resolved, and the harness's own validator decides whether
 * that is a runnable release.
 */
export async function startFleetPanelRollout(
  draft: FleetRolloutDraft,
  deps: FleetPanelRolloutDeps,
): Promise<void> {
  if (active || state.request) return;
  const planId = `plan_${generateId()}`;
  const chatSessionId = `fleet-panel-${planId}`;
  const built = buildFleetRolloutPlan(draft, {
    chatSessionId,
    planId,
    targets: deps.targets,
  });
  if (built.ok === false) {
    publish({
      phase: 'failed',
      planId: null,
      request: null,
      error: null,
      errorCodes: built.errors.map(error => error.code),
      resumable: false,
    });
    return;
  }
  // The previous release keeps its own key, so it is cleared explicitly rather
  // than by the store's one-plan-per-session rule.
  if (state.planId) {
    const previous = store.getById(state.planId);
    if (previous) store.clear(previous.chatSessionId);
  }
  lastDeps = deps;
  store.set(built.plan);
  await approveAndRun(built.plan, chatSessionId, deps);
}

/**
 * Puts the unfinished steps of a paused release back in front of the operator.
 *
 * The failed and skipped steps return to pending and every unfinished step
 * re-enters approval: the grants the previous round issued are gone, and
 * nothing runs without a fresh approval. Steps that already finished are kept
 * and never re-run.
 */
export async function reapproveFleetPanelRollout(): Promise<void> {
  const plan = currentPlan();
  const deps = lastDeps;
  if (!plan || !deps || active || state.request) return;
  const recovery = getPlanRecovery(plan);
  if (recovery?.kind === 'unknown') return;
  if (plan.status === 'rolling_back' || plan.status === 'rolled_back') {
    publish({
      phase: 'failed',
      planId: plan.id,
      request: null,
      error: 'This release was rolled back; re-approving it would run the change again.',
      errorCodes: [],
      resumable: false,
    });
    return;
  }
  if (!isResumable(plan)) {
    publish({
      phase: 'failed',
      planId: plan.id,
      request: null,
      error: 'This release has nothing left to approve.',
      errorCodes: [],
      resumable: false,
    });
    return;
  }
  sharedPlanGrantStore.revokePlan(plan.id);
  if (recovery?.kind === 'verify') return runApprovedPlan(plan, plan.chatSessionId, deps);
  const review = preparePlanReview(plan);
  store.set(review);
  await approveAndRun(review, plan.chatSessionId, deps);
}

export async function inspectFleetPanelRollout(): Promise<void> {
  const plan = currentPlan();
  if (!plan || plan.status !== 'executing' || !lastDeps || active || state.request || !state.canInspect) return;
  const recovery = getPlanRecovery(plan);
  if (recovery?.kind !== 'unknown' || !recovery.inspection || plan.steps.some(step => step.status === 'running')) return;
  sharedPlanGrantStore.revokePlan(plan.id);
  await runApprovedPlan(plan, plan.chatSessionId, lastDeps);
}

/** End an idle failure, keeping the registry receipt and the audit trail. */
export function endFleetPanelRollout(expected: FleetPanelRolloutState): boolean {
  if (state !== expected || state.phase !== 'failed' || active || state.request) return false;
  const plan = currentPlan();
  if (plan?.steps.some(step => step.status === 'running')) return false;
  if (plan) {
    sharedPlanGrantStore.revokePlan(plan.id);
    if (plan.status !== 'completed' && plan.status !== 'rolled_back' && plan.status !== 'aborted') {
      store.setPlanStatus(plan.id, 'aborted');
      (lastDeps?.audit ?? getGlobalAuditLog())?.record(plan.chatSessionId, {
        kind: 'plan', planId: plan.id, status: 'aborted', message: 'User ended release without rollback.',
      });
    }
    store.clear(plan.chatSessionId);
  }
  lastDeps = undefined;
  publish(IDLE_STATE);
  return true;
}

/** Stops the release in flight, if any. */
export function cancelFleetPanelRollout(): void {
  active?.abort.abort();
}

/** Test helper: drops the panel's plan, its state and its collaborators. */
export function _resetFleetPanelControllerForTests(): void {
  active?.abort.abort();
  active = undefined;
  lastDeps = undefined;
  interactionCounter = 0;
  runCounter = 0;
  // The plan is looked up through the state, so it is captured before the
  // state is emptied.
  const plan = currentPlan();
  state = IDLE_STATE;
  listeners.clear();
  if (plan) store.clear(plan.chatSessionId);
}
