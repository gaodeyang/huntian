/**
 * The architecture run: compose, approve, and report.
 *
 * The run is the panel's own, exactly like a rollout composed in the panel: it
 * writes a plan into a plan store of its own, raises the card itself, and the
 * answer is applied by the same `applyPlanAnswer` — which is what issues the
 * one-shot grants. The plan lives under `fleet-architecture-<planId>`, so it
 * never collides with a chat's plan and never with a rollout composed in the
 * panel, and the card is raised with the `fleet-panel` source, so it appears
 * in the panel and nowhere else.
 *
 * What an approved architecture plan means is decided by whoever runs it: the
 * approval freezes the expectation each machine is expected to meet, and the
 * work of meeting it belongs to the executor. This controller is the seam
 * between the two — it holds the approval, hands the approved machines to the
 * executor, and publishes what the operator decided, machine by machine.
 */

import { useSyncExternalStore } from 'react';

import { generateId } from '../../infrastructure/ai/aiChatStreamingSupport';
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
import { getGlobalAuditLog, type AuditSink } from '../../infrastructure/ai/harness/policy/auditLog';
import {
  requestInteraction as defaultRequestInteraction,
  resolveInteraction,
} from '../../infrastructure/ai/shared/interaction/gate';
import type {
  InteractionRequest,
  StepDecision,
} from '../../infrastructure/ai/shared/interaction/types';
import { buildArchitecturePlan, type ArchitecturePlanDraft } from './architecturePlanDraft';
import { registerArchitectureWindows } from './architectureWindowsStore';
import {
  architectureTargetsOf,
  executeArchitectureRun,
} from './architectureExecutor';

/** Where the run is. */
export type ArchitectureRunPhase =
  /** Nothing has been proposed. */
  | 'idle'
  /** The card is on screen, or it was deferred and can be raised again. */
  | 'awaiting-approval'
  /** The operator approved the plan, and there was nothing to configure. */
  | 'approved'
  /** The operator rejected the plan. */
  | 'rejected'
  /** The machines are being configured, one window each. */
  | 'running'
  /** Every machine has been worked on. */
  | 'completed'
  /** The operator stopped the run. */
  | 'aborted'
  /** The run could not be carried out. */
  | 'failed';

/** One machine of the plan, and what the operator decided about it. */
export interface ArchitectureRunMachine {
  stepId: string;
  hostId: string;
  hostLabel: string;
  unitName: string;
  role: string;
  /** What the machine is expected to have, one line per requirement. */
  requirements: string[];
  status: 'pending' | 'approved' | 'rejected';
}

export interface ArchitectureRunState {
  phase: ArchitectureRunPhase;
  planId: string | null;
  /** The card the operator has to answer, when one is pending. */
  request: InteractionRequest | null;
  /** The harness's own words about why the run stopped, when it stopped badly. */
  error: string | null;
  /** The machines of the plan, in the order the declaration named them. */
  machines: ArchitectureRunMachine[];
}

export interface ArchitectureRunDeps {
  /** Injected in tests; the app reads the shared gate. */
  requestInteraction?: typeof defaultRequestInteraction;
  /** Injected in tests; the app reads the global audit log. */
  audit?: AuditSink;
  /** Injected in tests; the app runs the real executor. */
  execute?: typeof executeArchitectureRun;
}

/** The panel's own plan store: a chat's plan never lands here. */
const store = new OpsPlanStore();

const IDLE_STATE: ArchitectureRunState = {
  phase: 'idle',
  planId: null,
  request: null,
  error: null,
  machines: [],
};

let state: ArchitectureRunState = IDLE_STATE;
const listeners = new Set<() => void>();
let interactionCounter = 0;
/** The run in flight, so the operator can stop it. */
let runAbort: AbortController | undefined;

function publish(next: ArchitectureRunState): void {
  state = next;
  for (const listener of listeners) listener();
}

export function getArchitectureRunState(): ArchitectureRunState {
  return state;
}

export function subscribeArchitectureRun(listener: () => void): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useArchitectureRun(): ArchitectureRunState {
  return useSyncExternalStore(
    subscribeArchitectureRun,
    getArchitectureRunState,
    getArchitectureRunState,
  );
}

/**
 * Answers the card the run raised.
 *
 * The card lives in the same gate as the chat's, so answering it goes through
 * the same registry — a stale click is a no-op and the first answer wins.
 */
export function answerArchitectureInteraction(
  interactionId: string,
  payload: {
    value?: unknown;
    decisions?: Record<string, StepDecision>;
    edits?: Record<string, { title?: string; detail?: string }>;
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

/** Skips or defers the card the run raised. */
export function skipArchitectureInteraction(
  interactionId: string,
  status: 'skipped' | 'deferred',
): void {
  resolveInteraction({ interactionId, status, answeredAt: Date.now() });
}

/** The machines of a plan, as the operator decided them. */
function machinesOf(plan: OpsPlan): ArchitectureRunMachine[] {
  return plan.steps.map(step => ({
    stepId: step.id,
    hostId: step.hosts[0] ?? '',
    hostLabel: step.hostLabels?.[step.hosts[0] ?? ''] ?? step.title,
    unitName: step.agent?.unitName ?? '',
    role: step.agent?.role ?? '',
    requirements: step.agent?.requirements ?? [],
    status: step.status === 'approved'
      ? 'approved'
      : step.status === 'rejected'
        ? 'rejected'
        : 'pending',
  }));
}

/**
 * Composes the plan, raises the card and applies the answer.
 *
 * The panel does not wait for this: the controller publishes the phase, the
 * card and the outcome, and the panel renders what the controller says.
 */
export async function startArchitectureRun(
  draft: ArchitecturePlanDraft,
  deps: ArchitectureRunDeps = {},
): Promise<void> {
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  const audit = deps.audit ?? getGlobalAuditLog();

  const planId = `plan_${generateId()}`;
  const chatSessionId = `fleet-architecture-${planId}`;
  const built = buildArchitecturePlan(draft, { chatSessionId, planId });
  if (built.ok === false) {
    publish({
      phase: 'idle',
      planId: null,
      request: null,
      error: built.errors[0]?.code ?? 'no-work',
      machines: [],
    });
    return;
  }

  // The previous run keeps its own key, so it is cleared explicitly rather
  // than by the store's one-plan-per-session rule.
  if (state.planId) {
    const previous = store.getById(state.planId);
    if (previous) store.clear(previous.chatSessionId);
  }
  store.set(built.plan);

  const request = buildPlanApprovalRequest(built.plan, {
    source: 'fleet-panel',
    interactionId: `fleet-architecture-approval_${planId}_${++interactionCounter}`,
  });
  publish({
    phase: 'awaiting-approval',
    planId,
    request,
    error: null,
    machines: machinesOf(built.plan),
  });

  const answer = await requestInteraction(request);
  publish({
    phase: 'awaiting-approval',
    planId,
    request: null,
    error: null,
    machines: machinesOf(built.plan),
  });

  const outcome = await applyPlanAnswer(planId, answer, {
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
              message: `Architecture approval decision: ${event.decision ?? 'none'}`,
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

  const plan = outcome.plan ?? store.getById(planId);
  if (outcome.status !== 'answered' || !plan) {
    publish({
      phase: 'awaiting-approval',
      planId,
      request: null,
      error: null,
      machines: machinesOf(plan ?? built.plan),
    });
    return;
  }

  const machines = machinesOf(plan);
  const approved = machines.filter(machine => machine.status === 'approved');
  // The approved machines are the ones the fleet is about to work on, so they
  // enter the registry here: a window opened for one of them shows what the
  // plan expects of it, whether or not the executor has said anything yet.
  if (plan.status !== 'rejected') {
    registerArchitectureWindows(planId, approved);
  }

  if (plan.status === 'rejected') {
    publish({ phase: 'rejected', planId, request: null, error: null, machines });
    return;
  }
  if (approved.length === 0) {
    // The plan was approved, but every machine in it was turned down: there is
    // nothing for the executor to do, and saying so is better than a run that
    // opens no windows.
    publish({ phase: 'approved', planId, request: null, error: null, machines });
    return;
  }

  // The approval is the authority; the executor spends it. Each machine gets
  // its own window and its own turn, and the run is over when the last of
  // them has had its turn.
  const controller = new AbortController();
  runAbort = controller;
  publish({ phase: 'running', planId, request: null, error: null, machines });

  try {
    const summary = await (deps.execute ?? executeArchitectureRun)({
      planId,
      goal: plan.goal,
      machines: architectureTargetsOf(
        plan.steps.filter(step => step.status === 'approved'),
        draft.hosts,
      ),
      hosts: draft.hosts,
      signal: controller.signal,
    });
    publish({
      phase: summary.aborted ? 'aborted' : 'completed',
      planId,
      request: null,
      error: null,
      machines,
    });
  } catch (error) {
    publish({
      phase: 'failed',
      planId,
      request: null,
      error: error instanceof Error ? error.message : String(error),
      machines,
    });
  } finally {
    if (runAbort === controller) runAbort = undefined;
  }
}

/**
 * Stops the run.
 *
 * The machines already changed stay changed: a run stopped half way is a
 * half-finished run, not an undone one.
 */
export function stopArchitectureRun(): void {
  runAbort?.abort('The run was stopped.');
}

/** Test helper: drops the run, its state and its plan. */
export function _resetArchitectureRunForTests(): void {
  const plan = state.planId ? store.getById(state.planId) : undefined;
  runAbort?.abort('The test ended.');
  runAbort = undefined;
  state = IDLE_STATE;
  listeners.clear();
  interactionCounter = 0;
  if (plan) store.clear(plan.chatSessionId);
}
