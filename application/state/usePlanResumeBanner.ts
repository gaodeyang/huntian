/**
 * Resume affordance for interrupted plans (spec.md §3.1 "Reconcile").
 *
 * Nothing auto-runs at boot — the banner is the explicit affordance:
 * - `resume`    — an `executing` plan with no step in flight and unfinished
 *                 steps left (boot reconcile marked the interrupted ones
 *                 `failed (interrupted)`, or a step failure paused the run).
 *                 The button sends a canned message; the model answers it
 *                 with `plan_resume`, which re-arms every unfinished step
 *                 through a fresh approval cycle.
 * - `read-only` — another window holds a live ownership claim (boot
 *                 reconcile report or a lost claim race). This window only
 *                 renders the plan; a stale claim is taken over at the next
 *                 boot reconcile.
 */

import { useEffect, useState } from 'react';
import { getGlobalAuditLog } from '../../infrastructure/ai/harness/policy/auditLog';

import {
  globalOpsPlanStore,
  sharedPlanGrantStore,
  type OpsPlan,
} from '../../infrastructure/ai/harness/policy/planStore';
import {
  getGlobalPlanPersistence,
  type PlanOwnership,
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
  if (reconcileReport?.liveOwner) {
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
  if (!plan || plan.status !== 'executing') return null;
  // Steps in flight: either this window is driving (no affordance) or the
  // liveOwner case above already covered the foreign driver.
  if (plan.steps.some(step => step.status === 'running')) return null;
  const unfinished = plan.steps.filter(
    step => step.status !== 'done' && step.status !== 'rejected',
  );
  if (unfinished.length === 0) return null;
  return {
    kind: 'resume',
    planId: plan.id,
    goal: plan.goal,
    failedStepId: plan.steps.find(step => step.status === 'failed')?.id,
    interrupted: plan.steps
      .filter(step => step.status === 'failed'
        && (step.statusReason ?? '').includes(INTERRUPTED_REASON))
      .map(step => step.id),
  };
}

/** End an idle plan only. This is not the stop path for an active turn. */
export function endPausedPlan(
  chatSessionId: string,
  expectedPlanId: string,
  busy: boolean,
  store = globalOpsPlanStore,
  grants = sharedPlanGrantStore,
  ownership = getGlobalPlanPersistence()?.getOwnership(chatSessionId),
  report = getPlanReconcileReports().find(item => item.chatSessionId === chatSessionId),
): boolean {
  const plan = store.get(chatSessionId);
  if (busy || !plan || plan.id !== expectedPlanId) return false;
  const banner = derivePlanBannerState({ plan, ownership, reconcileReport: report });
  if (banner?.kind !== 'resume') return false;
  // Mutate once so subscribers never observe a partially abandoned plan.
  // Preserve the exact step history, including failures and completed work.
  grants.revokePlan(plan.id);
  store.setPlanStatus(plan.id, 'aborted');
  getGlobalAuditLog()?.record(chatSessionId, {
    kind: 'plan', planId: plan.id, status: 'aborted',
    message: 'User ended the paused plan. No steps were retried or rolled back.',
  });
  return true;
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

  return state;
}
