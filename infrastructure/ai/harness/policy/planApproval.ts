/**
 * Plan approval — binds the plan store to the interaction protocol
 * (docs/huntian/interactions.md §4.5 and §5.3, spec.md §3.1).
 *
 * The gate request is only the wake-up: every decision, edit and grant is
 * applied to the OpsPlanStore, which is the source of truth the wave
 * scheduler subscribes to. Approval may arrive minutes later or after a
 * restart, so nothing here awaits scheduler state — it only mutates the
 * store and reports what changed.
 */

import { requestInteraction as defaultRequestInteraction } from '../../shared/interaction/gate';
import type {
  InteractionAnswer,
  InteractionRequest,
  InteractionScope,
  InteractionSource,
  InteractionStatus,
  PlanStepRolloutView,
  PlanStepView,
} from '../../shared/interaction/types';
import {
  changesFrozenExecution,
  globalOpsPlanStore,
  invocationHash,
  sharedPlanGrantStore,
  stepInvocations,
  type OpsPlan,
  type OpsPlanStore,
  type PlanStep,
  type RolloutPolicy,
} from './planStore';
import type { InMemoryPlanGrantStore } from './permissionEngine';
import { redactSecretsForModel } from '../modelSecretRedaction';
import { describeRollout } from '../orchestration/rollout';

/** Approval-transition sink — the driver maps these onto audit records. */
export interface PlanApprovalEvent {
  /** 'approval' = one per-step decision; 'plan' = the batch's net outcome. */
  type: 'approval' | 'plan';
  planId: string;
  stepId?: string;
  /** approval events: the user's per-step decision. */
  decision?: 'approved' | 'rejected' | 'edited';
  /** plan events: resulting plan status, or the non-answered interaction status. */
  status?: string;
  summary?: string;
}

export interface PlanApprovalDeps {
  planStore?: OpsPlanStore;
  grants?: InMemoryPlanGrantStore;
  /** Injectable for tests (same pattern as askUserTool). */
  requestInteraction?: typeof defaultRequestInteraction;
  /** Optional audit sink for approval decisions and plan transitions. */
  onEvent?: (event: PlanApprovalEvent) => void;
}

export interface PlanApprovalOptions {
  /** Override the generated interaction id (re-approval needs a fresh one). */
  interactionId?: string;
  turnId?: string;
  scope?: InteractionScope;
  timeoutMs?: number;
  /**
   * Who raises the card.
   *
   * The chat raises it as `huntian`, so it renders in the chat's transcript.
   * The fleet panel raises it as `fleet-panel`, so it renders in the panel —
   * the same card, in the place the operator is looking.
   */
  source?: InteractionSource;
}

/** The card renders the rollout the step will walk, without the derived text. */
function toRolloutView(step: PlanStep): PlanStepRolloutView | undefined {
  const rollout = step.rollout;
  if (!rollout) return undefined;
  // Names over ids: the summary is what the user reads when deciding.
  const summary = describeRollout(
    step.hosts,
    rollout,
    host => step.hostLabels?.[host] ?? host,
  );
  return {
    strategy: rollout.strategy,
    ...(rollout.batchSize !== undefined ? { batchSize: rollout.batchSize } : {}),
    ...(rollout.canaryHosts?.length ? { canaryHosts: [...rollout.canaryHosts] } : {}),
    ...(rollout.healthCheck
      ? {
        healthCheck: {
          kind: rollout.healthCheck.kind,
          ...(rollout.healthCheck.command ? { command: rollout.healthCheck.command } : {}),
        },
      }
      : {}),
    onFailure: rollout.onFailure,
    ...(summary ? { summary } : {}),
  };
}

/** The card renders exactly what will run — frozen invocations included. */
export function toPlanStepViews(plan: OpsPlan): PlanStepView[] {
  return plan.steps.map((step) => ({
    id: step.id,
    ...(step.verifyAfter ? { verifyAfter: step.verifyAfter } : {}),
    title: step.title,
    ...(step.detail ? { detail: step.detail } : {}),
    ...(step.hosts.length ? { hosts: [...step.hosts] } : {}),
    ...(step.hostLabels ? { hostLabels: { ...step.hostLabels } } : {}),
    ...(step.group ? { group: step.group } : {}),
    ...(step.capabilityId ? { capabilityId: step.capabilityId } : {}),
    ...(step.dependsOn.length ? { dependsOn: [...step.dependsOn] } : {}),
    ...(step.invocation
      ? { invocation: { capabilityId: step.invocation.capabilityId, args: step.invocation.args } }
      : {}),
    ...(step.rollout ? { rollout: toRolloutView(step)! } : {}),
    ...(step.restore ? { restore: { ...step.restore } } : {}),
    ...(step.agent
      ? {
        agent: {
          kind: step.agent.kind,
          unitId: step.agent.unitId,
          unitName: step.agent.unitName,
          role: step.agent.role,
          requirements: [...step.agent.requirements],
        },
      }
      : {}),
  }));
}

export function buildPlanApprovalRequest(
  plan: OpsPlan,
  options: PlanApprovalOptions = {},
): InteractionRequest {
  return {
    // A re-approval after edits is a NEW interaction: the gate mirror resolves
    // already-answered ids instantly (gate.ts findMirroredOutcome).
    interactionId: options.interactionId ?? `plan-approval_${plan.id}_${crypto.randomUUID()}`,
    kind: 'plan-approval',
    source: options.source ?? 'huntian',
    backend: 'policy-ops',
    chatSessionId: plan.chatSessionId,
    ...(options.turnId ? { turnId: options.turnId } : {}),
    title: plan.goal,
    planId: plan.id,
    steps: toPlanStepViews({ ...plan, steps: plan.steps.filter(step => step.status !== 'done' && step.status !== 'rejected') }),
    ...(options.scope ? { scope: options.scope } : {}),
    // The card must outlive the turn — approval can come after a restart.
    persistence: 'session',
    ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
    allowDefer: true,
  };
}

export interface PlanApprovalOutcome {
  status: InteractionStatus;
  /** The plan after decisions/edits were applied (absent when unknown). */
  plan?: OpsPlan;
  /** Contradictions the card should have blocked; the store cascade is the backstop. */
  contradictions: string[];
  /** Model-facing summary written into the plan tool's result. */
  summary: string;
}

/** Drops the derived `summary` — the store keeps only what the scheduler reads. */
function toRolloutPolicy(view: PlanStepRolloutView): RolloutPolicy {
  return {
    strategy: view.strategy,
    ...(view.batchSize !== undefined ? { batchSize: view.batchSize } : {}),
    ...(view.canaryHosts?.length ? { canaryHosts: [...view.canaryHosts] } : {}),
    ...(view.healthCheck
      ? {
        healthCheck: {
          kind: view.healthCheck.kind,
          ...(view.healthCheck.command ? { command: view.healthCheck.command } : {}),
        },
      }
      : {}),
    onFailure: view.onFailure,
  };
}

function toStepPatch(patch: Partial<PlanStepView>): Partial<Omit<PlanStep, 'id' | 'status'>> {
  const { invocation, rollout, restore, ...rest } = patch;
  return {
    ...rest,
    ...(invocation
      ? { invocation: { capabilityId: invocation.capabilityId, args: invocation.args ?? {} } }
      : {}),
    ...(rollout ? { rollout: toRolloutPolicy(rollout) } : {}),
    ...(restore ? { restore: { ...restore } } : {}),
  };
}

function summarize(plan: OpsPlan): string {
  const counts = { approved: 0, rejected: 0, pending: 0, done: 0 };
  for (const step of plan.steps) {
    if (step.status === 'approved') counts.approved += 1;
    else if (step.status === 'rejected') counts.rejected += 1;
    else if (step.status === 'done') counts.done += 1;
    else counts.pending += 1;
  }
  if (plan.status === 'aborted') return 'The remaining steps were rejected. Completed work was not rolled back.';
  if (plan.status === 'rejected') {
    return 'The user rejected the plan. Do not execute any of its steps; propose a revised plan if the goal still stands.';
  }
  const parts = [`${counts.approved} approved`];
  if (counts.done) parts.push(`${counts.done} already done`);
  if (counts.rejected) parts.push(`${counts.rejected} rejected`);
  if (counts.pending) parts.push(`${counts.pending} awaiting re-approval after edits`);
  return `The user decided on plan ${plan.id}: ${parts.join(', ')}.`
    + (counts.pending
      ? ' Edited steps re-enter approval — propose them again before executing.'
      : '');
}

/**
 * Applies an approval answer to the store (spec.md §3.1):
 *
 * 1. Edits first — an edit that changes anything the approval froze (the
 *    invocation, the target hosts, the rollout shape) revokes that step's
 *    grants (hash mismatch) and returns the step to `pending`.
 * 2. Then decisions — rejection cascades to transitive dependents inside the
 *    store; contradictions are reported but cannot be persisted.
 * 3. Finally grants are (re-)issued for every step that ended `approved`:
 *    one one-shot key per frozen invocation, which is one per target host
 *    (plus the health probe) — spent at engine stage 4.
 */
export async function applyPlanAnswer(
  planId: string,
  answer: InteractionAnswer,
  deps: PlanApprovalDeps = {},
): Promise<PlanApprovalOutcome> {
  const store = deps.planStore ?? globalOpsPlanStore;
  const grants = deps.grants ?? sharedPlanGrantStore;
  const plan = store.getById(planId);
  if (plan && (plan.status === 'aborted' || store.isEnding(plan.chatSessionId))) {
    return { status: 'cancelled', contradictions: [], summary: 'Plan ended; approval discarded.' };
  }
  if (!plan) {
    return {
      status: answer.status,
      contradictions: [],
      summary: `Plan ${planId} no longer exists; the approval answer was discarded.`,
    };
  }
  if (answer.status !== 'answered') {
    const byStatus: Record<string, string> = {
      deferred: `The user deferred approval of plan ${planId}; it remains awaiting approval. Continue with work that does not depend on it.`,
      skipped: `The user skipped approval of plan ${planId}; it remains awaiting approval.`,
      timeout: `Approval of plan ${planId} timed out; it remains awaiting approval.`,
      cancelled: `Approval of plan ${planId} was cancelled because the turn is stopping.`,
    };
    const summary = byStatus[answer.status] ?? `Plan ${planId} was not approved.`;
    deps.onEvent?.({ type: 'plan', planId, status: answer.status, summary });
    return {
      status: answer.status,
      plan,
      contradictions: [],
      summary,
    };
  }

  // 1. Edits — revoke the grants of anything the approval froze. A changed
  //    command, a changed target list or a changed rollout shape all void the
  //    step's per-host grants, because none of them is what the user approved.
  if (answer.edits) {
    const patches: Record<string, Partial<Omit<PlanStep, 'id' | 'status'>>> = Object.create(null);
    const changes = [];
    for (const [stepId, patch] of Object.entries(answer.edits)) {
      const step = plan.steps.find(candidate => candidate.id === stepId);
      if (!step || step.status === 'done' || step.status === 'rejected') continue;
      const stepPatch = toStepPatch(patch);
      delete stepPatch.verifyAfter;
      const before = step.invocation?.args.command;
      const after = stepPatch.invocation?.args.command;
      if (typeof before === 'string' && typeof after === 'string' && before !== after) {
        changes.push({ stepId, before: redactSecretsForModel(before), after: redactSecretsForModel(after) });
      }
      if (changesFrozenExecution(step, stepPatch)) {
        for (const invocation of stepInvocations(step)) {
          grants.revoke({
            planId,
            stepId,
            invocationHash: await invocationHash(invocation),
          });
        }
      }
      patches[stepId] = stepPatch;
    }
    if (store.getById(planId) !== plan || store.isEnding(plan.chatSessionId)) {
      return { status: 'cancelled', contradictions: [], summary: 'Plan changed during edit.' };
    }
    for (const check of plan.steps.filter(step => step.verifyAfter)) {
      const source = plan.steps.find(step => step.id === check.verifyAfter);
      const action = source && { ...source, ...patches[source.id] };
      const probe = { ...check, ...patches[check.id] };
      if (!action || probe.invocation?.capabilityId !== 'terminal.execute' || typeof probe.invocation.args.command !== 'string'
        || !probe.invocation.args.command.trim() || probe.invocation.args.command.trim() === String(action.invocation?.args.command ?? '').trim()
        || action.hosts.length !== 1 || probe.hosts.length !== 1 || action.hosts[0] !== probe.hosts[0]
        || probe.dependsOn.length !== 1 || probe.dependsOn[0] !== action.id || probe.rollout || probe.restore
        || probe.verifyAfter !== check.verifyAfter || action.rollout?.onFailure === 'continue') {
        grants.revokePlan(planId);
        return { status: 'cancelled', contradictions: [], summary: 'Invalid verification edit. No steps ran.' };
      }
    }
    const edited = store.applyEdits(planId, patches);
    if (edited && changes.length) {
      const revision = { version: (plan.revisions?.at(-1)?.version ?? 1) + 1, at: Date.now(), reason: '',
        completed: plan.steps.filter(step => step.status === 'done').map(step => step.id), changes };
      store.set({ ...edited, revisions: [...(plan.revisions ?? []), revision] });
    }
  }

  // 2. Decisions — surface contradictions, then let the store cascade win.
  const decisions = { ...answer.decisions };
  // A required check and its action are an approval unit: never execute an unchecked change.
  for (const check of plan.steps) {
    if (check.verifyAfter && decisions[check.id] === 'rejected') decisions[check.verifyAfter] = 'rejected';
  }
  const contradictions = store.detectContradictions(planId, decisions);
  store.applyDecisions(planId, decisions);
  for (const [stepId, decision] of Object.entries(decisions)) {
    deps.onEvent?.({ type: 'approval', planId, stepId, decision });
  }

  // 3. Issue one-shot grants for every approved frozen invocation — one per
  //    target host (plus the health probe the card showed), each bound to that
  //    machine by the hash. A grant never covers a host the user did not see.
  const updated = store.getById(planId);
  if (updated?.status === 'approved') {
    const keys = [];
    for (const step of updated.steps) {
      if (step.status !== 'approved') continue;
      for (const invocation of stepInvocations(step)) {
        keys.push({ planId, stepId: step.id, invocationHash: await invocationHash(invocation) });
      }
    }
    if (store.getById(planId) !== updated) {
      return { status: 'cancelled', contradictions: [], summary: 'Plan changed before grants were issued.' };
    }
    grants.revokePlan(planId);
    for (const key of keys) grants.add(key);
  } else {
    grants.revokePlan(planId);
  }

  const summary = updated ? summarize(updated) : `Plan ${planId} was removed during approval.`;
  deps.onEvent?.({ type: 'plan', planId, status: updated?.status ?? 'removed', summary });
  return {
    status: 'answered',
    plan: updated,
    contradictions,
    summary,
  };
}

/**
 * Raises the plan-approval card and applies whatever comes back. The returned
 * outcome never throws on a non-answered status — the caller (the plan tool)
 * decides how to continue the turn.
 */
export async function requestPlanApproval(
  planId: string,
  deps: PlanApprovalDeps = {},
  options: PlanApprovalOptions = {},
): Promise<PlanApprovalOutcome> {
  const store = deps.planStore ?? globalOpsPlanStore;
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  const plan = store.getById(planId);
  if (!plan) {
    return {
      status: 'cancelled',
      contradictions: [],
      summary: `Plan ${planId} no longer exists; approval was not requested.`,
    };
  }
  const request = buildPlanApprovalRequest(plan, options);
  const answer = await requestInteraction(request);
  if (answer.interactionId !== request.interactionId || store.getById(planId) !== plan) {
    return { status: 'cancelled', contradictions: [], summary: 'The plan changed while awaiting approval. No decision was applied.' };
  }
  return applyPlanAnswer(planId, answer, deps);
}
