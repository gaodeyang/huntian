/**
 * Resume affordance for interrupted plans (spec.md §3.1 "Reconcile").
 *
 * Nothing auto-runs at boot — the banner is the explicit affordance:
 * - `resume`    — an `executing` plan with no step in flight and unfinished
 *                 steps left. An unknown result blocks resume. A failed probe
 *                 requires separate approval before continuing the rollout.
 * - `read-only` — another window holds a live ownership claim (boot
 *                 reconcile report or a lost claim race). This window only
 *                 renders the plan; a stale claim is taken over at the next
 *                 boot reconcile.
 */

import { useEffect, useState } from 'react';
import { redactSecretsForModel } from '../../infrastructure/ai/harness/modelSecretRedaction';
import type { AgentRuntime } from '../../infrastructure/ai/harness/agentRuntime';
import { clearInteractionIds, getPendingInteractionRequests } from '../../infrastructure/ai/shared/interaction/gate';
import { getPlanRecovery, type PlanRecovery } from '../../infrastructure/ai/harness/orchestration/planRecovery';
import { getGlobalAuditLog } from '../../infrastructure/ai/harness/policy/auditLog';

import {
  globalOpsPlanStore,
  sharedPlanGrantStore,
  type OpsPlan,
} from '../../infrastructure/ai/harness/policy/planStore';
import {
  getGlobalPlanPersistence,
  type PlanOwnership,
  type PlanPersistence,
} from '../../infrastructure/ai/harness/policy/planPersistence';
import {
  getPlanReconcileReports,
  initGlobalPlanReconcile,
  INTERRUPTED_REASON,
  type PlanReconcileReport,
} from '../../infrastructure/ai/harness/orchestration/planReconcile';

export interface PlanBannerState {
  kind: 'resume' | 'read-only';
  planId: string;
  goal: string;
  /** Step ids marked `failed (interrupted)` (resume variant only). */
  interrupted: string[];
  ownerWindowId?: number;
  failedStepId?: string;
  failure?: { reason: string; blocked: string[]; targets: string[]; repairable: boolean; verification: boolean };
  revision?: OpsPlan;
  completed?: number;
  total?: number;
  recovery?: PlanRecovery;
}

export interface DerivePlanBannerInput {
  plan?: OpsPlan;
  ownership?: PlanOwnership;
  /** Boot-reconcile report for the session, when one exists. */
  reconcileReport?: PlanReconcileReport | null;
}

/** Pure derivation — unit-tested without React. */
export function derivePlanBannerState(input: DerivePlanBannerInput): PlanBannerState | null {
  const { plan, ownership, reconcileReport } = input;

  // A live owner seen at boot wins over everything: this window never even
  // loaded the plan for driving (hydrate did, but no claim was made).
  if (plan && plan.status !== 'executing') return null;
  if (reconcileReport?.liveOwner && (!plan || plan.id === reconcileReport.planId)) {
    return {
      kind: 'read-only',
      planId: reconcileReport.planId,
      goal: reconcileReport.goal,
      interrupted: [],
      ...(reconcileReport.ownerWindowId !== undefined
        ? { ownerWindowId: reconcileReport.ownerWindowId }
        : {}),
    };
  }
  if (ownership?.state === 'read-only' && plan) {
    return {
      kind: 'read-only',
      planId: plan.id,
      goal: plan.goal,
      interrupted: [],
      ...(ownership.ownerWindowId !== undefined
        ? { ownerWindowId: ownership.ownerWindowId }
        : {}),
    };
  }
  if (!plan) return null;
  // Steps in flight: either this window is driving (no affordance) or the
  // liveOwner case above already covered the foreign driver.
  if (plan.steps.some(step => step.status === 'running')) return null;
  const unfinished = plan.steps.filter(
    step => step.status !== 'done' && step.status !== 'rejected',
  );
  if (unfinished.length === 0) return null;
  const failed = plan.steps.find(step => step.status === 'failed');
  const recovery = getPlanRecovery(plan);
  return {
    kind: 'resume',
    revision: plan,
    completed: plan.steps.filter(step => step.status === 'done').length,
    total: plan.steps.length,
    planId: plan.id,
    goal: plan.goal,
    failedStepId: failed?.id,
    failure: failed && {
      reason: redactSecretsForModel(failed.statusReason ?? '').slice(0, 600),
      blocked: plan.steps.filter(step => step.status === 'skipped').map(step => step.id),
      targets: failed.hosts.map(host => failed.hostLabels?.[host] ?? host),
      repairable: !recovery && !failed.restore && failed.invocation?.capabilityId === 'terminal.execute'
        && typeof failed.invocation.args.command === 'string',
      verification: !!failed.verifyAfter,
    },
    recovery,
    interrupted: plan.steps
      .filter(step => step.status === 'failed'
        && (step.statusReason ?? '').includes(INTERRUPTED_REASON))
      .map(step => step.id),
  };
}

function commitEnd(plan: OpsPlan, store: typeof globalOpsPlanStore, grants: typeof sharedPlanGrantStore): void {
  const { chatSessionId } = plan;
  // Mutate once so subscribers never observe a partially abandoned plan.
  // Preserve the exact step history, including failures and completed work.
  grants.revokePlan(plan.id);
  store.set(plan);
  const stale = getPendingInteractionRequests().filter(request => request.kind === 'plan-approval'
    && request.chatSessionId === chatSessionId && request.planId === plan.id);
  if (stale.length) clearInteractionIds(stale.map(request => request.interactionId));
  getGlobalAuditLog()?.record(chatSessionId, {
    kind: 'plan', planId: plan.id, status: 'aborted',
    message: 'User ended the paused plan. No steps were retried or rolled back.',
  });
}

/** Stop only the reply that produced this failure, never an unrelated turn. */
export async function endPausedPlan(
  plan: OpsPlan,
  runtime: Pick<AgentRuntime, 'planTurnState' | 'getSessionStateStore'>,
  stopReply: (id: string) => Promise<void>,
  stillSelected: () => boolean,
  { store = globalOpsPlanStore, grants = sharedPlanGrantStore, persistence = getGlobalPlanPersistence() }: {
    store?: typeof globalOpsPlanStore;
    grants?: typeof sharedPlanGrantStore;
    persistence?: Pick<PlanPersistence, 'getOwnership' | 'saveEnd'>;
  } = {},
): Promise<boolean> {
  const id = plan.chatSessionId;
  const eligible = () => store.get(id) === plan && derivePlanBannerState({
    plan, ownership: persistence?.getOwnership(id),
    reconcileReport: getPlanReconcileReports().find(report => report.chatSessionId === id),
  })?.kind === 'resume';
  return store.withEndLock(plan, async () => {
    if (!stillSelected() || !eligible()) return false;
    const turn = runtime.planTurnState(id, plan.id);
    if (turn === 'busy') return false;
    if (turn === 'replying') {
      if (getPendingInteractionRequests().some(r => r.chatSessionId === id && r.planId !== plan.id)) return false;
      await stopReply(id);
    }
    if (!stillSelected() || !eligible() || runtime.planTurnState(id, plan.id) !== 'idle') return false;
    const ended: OpsPlan = { ...plan, status: 'aborted', updatedAt: Date.now() };
    if (persistence && !await persistence.saveEnd(plan, ended)) return false;
    if (store.get(id) !== plan) return false;
    commitEnd(ended, store, grants);
    const session = runtime.getSessionStateStore();
    if (session.get(id).planId === plan.id) session.mergePlan(id, []);
    return true;
  });
}

/**
 * Banner state for the active chat session. `enabled` should gate on the
 * huntian agent — only policy-ops sessions carry an ops plan.
 */
export function usePlanResumeBanner(
  chatSessionId: string | null,
  enabled: boolean,
): PlanBannerState | null {
  const [state, setState] = useState<PlanBannerState | null>(null);

  useEffect(() => {
    if (!enabled || !chatSessionId) {
      setState(null);
      return;
    }
    let disposed = false;
    const unsubscribers: Array<() => void> = [];

    const recompute = () => {
      if (disposed) return;
      const plan = globalOpsPlanStore.get(chatSessionId);
      const ownership = getGlobalPlanPersistence()?.getOwnership(chatSessionId);
      const reconcileReport = getPlanReconcileReports()
        .find(report => report.chatSessionId === chatSessionId) ?? null;
      setState(derivePlanBannerState({ plan, ownership, reconcileReport }));
    };

    unsubscribers.push(globalOpsPlanStore.subscribe((plan) => {
      if (plan.chatSessionId === chatSessionId) recompute();
    }));
    recompute();

    // The boot reconcile hydrates plans and produces the reports; ownership
    // subscriptions only exist once its persistence singleton is up. Both
    // inits are idempotent, so awaiting here is safe in every window.
    void initGlobalPlanReconcile()
      .catch(() => undefined)
      .then(() => {
        if (disposed) return;
        const persistence = getGlobalPlanPersistence();
        if (persistence) {
          unsubscribers.push(persistence.subscribeOwnership((sessionId) => {
            if (sessionId === chatSessionId) recompute();
          }));
        }
        recompute();
      });

    return () => {
      disposed = true;
      for (const unsubscribe of unsubscribers) unsubscribe();
    };
  }, [chatSessionId, enabled]);

  if (!enabled || !chatSessionId || (state?.revision && state.revision.chatSessionId !== chatSessionId)) return null;
  return state;
}
