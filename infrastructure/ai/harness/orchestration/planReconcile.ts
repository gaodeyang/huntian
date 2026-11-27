/**
 * Boot reconcile for interrupted plans (spec.md §3.1 "Reconcile",
 * huntianAgent.md §sessions). At renderer startup — after the plan store has
 * hydrated from `sessions/* /plan.json` — every plan still marked `executing`
 * is examined:
 *
 * - A FRESH ownership claim (heartbeat within the 15 s staleness window)
 *   means another window is live-driving the plan. It is reported
 *   `liveOwner` and left untouched — the second window renders read-only
 *   and may only take over once the claim goes stale.
 * - A stale or absent claim means the previous run died mid-step. Steps
 *   still `running` become `failed (interrupted)`, `reconciledAt` is
 *   persisted, and the plan is reported resumable.
 *
 * Nothing auto-runs at boot: resume is an explicit affordance — the
 * `plan_resume` tool re-arms failed/skipped steps through a fresh approval
 * cycle, and only user approval restarts the scheduler.
 */

import {
  globalOpsPlanStore,
  type OpsPlanStore,
} from '../policy/planStore';
import type { AuditSink } from '../policy/auditLog';
import { getGlobalAuditLog, initGlobalAuditLog } from '../policy/auditLog';
import type { PersistedPlanRecord, PlanPersistenceBridge } from '../policy/planPersistence';

/** Step failure reason written by the boot reconcile (spec.md §3.1). */
export const INTERRUPTED_REASON = '(interrupted)';

/** Mirrors the main-process OWNERSHIP_STALE_MS (sessionStore.cjs). */
export const OWNERSHIP_STALE_MS = 15000;

export interface PlanReconcileReport {
  chatSessionId: string;
  planId: string;
  goal: string;
  /** Another window holds a fresh claim — this window stays read-only. */
  liveOwner: boolean;
  ownerWindowId?: number;
  /** Step ids marked `failed (interrupted)` by this reconcile pass. */
  interrupted: string[];
  /** True when unfinished steps remain and the plan can be resumed. */
  resumable: boolean;
}

export interface PlanReconcileDeps {
  bridge: Pick<PlanPersistenceBridge, 'listPlans' | 'setPlan'>;
  store?: OpsPlanStore;
  now?: () => number;
  stalenessMs?: number;
  /** Defaults to the global audit log; pass null to silence (tests). */
  audit?: AuditSink | null;
}

function isResumable(plan: { steps: Array<{ status: string }> }): boolean {
  return plan.steps.some(step => step.status !== 'done' && step.status !== 'rejected');
}

export async function reconcilePlans(deps: PlanReconcileDeps): Promise<PlanReconcileReport[]> {
  const store = deps.store ?? globalOpsPlanStore;
  const now = deps.now ?? (() => Date.now());
  const stalenessMs = deps.stalenessMs ?? OWNERSHIP_STALE_MS;
  const audit = deps.audit === undefined ? (getGlobalAuditLog() ?? initGlobalAuditLog()) : deps.audit;

  let listed;
  try {
    listed = await deps.bridge.listPlans();
  } catch {
    return [];
  }
  if (!listed.ok || !listed.entries) return [];

  const reports: PlanReconcileReport[] = [];
  for (const entry of listed.entries) {
    const report = await reconcileEntry(entry.chatSessionId, entry.record);
    if (report) reports.push(report);
  }
  return reports;

  async function reconcileEntry(
    chatSessionId: string,
    record: PersistedPlanRecord,
  ): Promise<PlanReconcileReport | undefined> {
    const plan = record.plan;
    if (!plan || plan.status !== 'executing') return undefined;

    // A live owner is driving this plan in another window — read-only here.
    const fresh = record.ownerWindowId !== undefined
      && record.heartbeatAt !== undefined
      && now() - record.heartbeatAt <= stalenessMs;
    if (fresh) {
      return {
        chatSessionId,
        planId: plan.id,
        goal: plan.goal,
        liveOwner: true,
        ...(record.ownerWindowId !== undefined ? { ownerWindowId: record.ownerWindowId } : {}),
        interrupted: [],
        resumable: false,
      };
    }

    // Hydration normally ran before reconcile; be robust when it did not.
    if (!store.getById(plan.id)) store.set(plan);

    const interrupted: string[] = [];
    for (const step of plan.steps) {
      if (step.status !== 'running') continue;
      store.setStepStatus(plan.id, step.id, 'failed', INTERRUPTED_REASON);
      interrupted.push(step.id);
    }

    const updated = store.getById(plan.id);
    if (!updated) return undefined;
    const reconciledAt = now();
    try {
      await deps.bridge.setPlan(chatSessionId, { plan: updated, reconciledAt });
    } catch {
      // The in-memory store is already corrected; the marker retries with the
      // next write-through. Reconcile must never block boot.
    }
    audit?.record(chatSessionId, {
      kind: 'plan',
      planId: plan.id,
      status: updated.status,
      message: interrupted.length
        ? `Boot reconcile: marked ${interrupted.length} interrupted step(s) failed (${interrupted.join(', ')}). Resume requires re-approval; nothing runs automatically.`
        : `Boot reconcile: plan was paused at shutdown. Resume requires re-approval; nothing runs automatically.`,
    });

    return {
      chatSessionId,
      planId: plan.id,
      goal: plan.goal,
      liveOwner: false,
      interrupted,
      resumable: isResumable(updated),
    };
  }
}

// --- app-wide singleton ----------------------------------------------------------

let globalReconcilePromise: Promise<PlanReconcileReport[] | undefined> | undefined;
let globalReports: PlanReconcileReport[] = [];

/**
 * Idempotent boot entry: hydrates plans from disk (via the plan-persistence
 * singleton) and reconciles the interrupted ones. Called once at renderer
 * startup; the policy-ops driver's lazy persistence init stays a no-op after.
 */
export function initGlobalPlanReconcile(): Promise<PlanReconcileReport[] | undefined> {
  if (!globalReconcilePromise) {
    globalReconcilePromise = (async () => {
      // Imported lazily so planReconcile stays loadable without the bridge.
      const { initGlobalPlanPersistence, createHuntianPlanPersistenceBridge } = await import('../policy/planPersistence');
      await initGlobalPlanPersistence();
      const bridge = createHuntianPlanPersistenceBridge();
      if (!bridge) return undefined;
      globalReports = await reconcilePlans({ bridge });
      return globalReports;
    })();
  }
  return globalReconcilePromise;
}

/** Snapshot for UI resume affordances; empty until the boot reconcile ran. */
export function getPlanReconcileReports(): PlanReconcileReport[] {
  return [...globalReports];
}

export function _resetGlobalPlanReconcileForTests(): void {
  globalReconcilePromise = undefined;
  globalReports = [];
}
