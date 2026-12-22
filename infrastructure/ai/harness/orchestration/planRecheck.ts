import { requestPlanApproval, type PlanApprovalDeps, type PlanApprovalOptions } from '../policy/planApproval';
import { OpsPlanStore, sharedPlanGrantStore, type OpsPlan } from '../policy/planStore';
import { requestInteraction } from '../../shared/interaction/gate';
import { executeFleetPlan, type FleetPlanExecutionDeps } from './planExecution';
import { afterVerifiedBatch, buildProbePlan, type PlanRecovery } from './planRecovery';

export interface RecheckOptions {
  plan: OpsPlan;
  recovery: Extract<PlanRecovery, { kind: 'verify' }>;
  title?: string;
  store: OpsPlanStore;
  canProceed: () => boolean;
  approval: PlanApprovalOptions;
  grants?: PlanApprovalDeps['grants'];
  request?: PlanApprovalDeps['requestInteraction'];
  execution: () => Promise<Omit<FleetPlanExecutionDeps, 'store' | 'requireExitCode'>>;
  audit?: FleetPlanExecutionDeps['audit'];
}

export async function recheckBatch(options: RecheckOptions): Promise<{ passed: boolean; summary: string }> {
  const { plan, recovery, store, approval, audit } = options;
  const current = () => store.get(plan.chatSessionId) === plan && options.canProceed();
  const probe = buildProbePlan(plan, recovery, options.title);
  // Only the probe, never the original change or its restore pair, may be approved here.
  const probeStore = new OpsPlanStore();
  probeStore.set(probe);
  const grants = options.grants ?? sharedPlanGrantStore;
  const unavailable = { passed: false, summary: 'Probe not approved or plan changed. Nothing was run.' };
  const link = { planId: plan.id, stepId: recovery.stepId, turnId: approval.turnId };
  try {
    const outcome = await requestPlanApproval(probe.id, {
      planStore: probeStore, grants,
      requestInteraction: async request => {
        const answer = await (options.request ?? requestInteraction)({ ...request, metadata: { probeOnly: true } });
        if (!current() || Object.keys(answer.edits ?? {}).length || answer.interactionId !== request.interactionId) {
          return { interactionId: request.interactionId, status: 'cancelled', answeredAt: Date.now() };
        }
        return answer;
      },
    }, approval);
    audit?.record(plan.chatSessionId, { ...link, kind: 'approval', message: `Probe ${probe.id}: ${outcome.status} (${outcome.plan?.status ?? 'unavailable'})` });
    if (outcome.plan?.status !== 'approved' || !current()) return unavailable;
    const execution = await options.execution();
    if (execution.signal.aborted || !current()) {
      await execution.releaseSessions?.();
      return unavailable;
    }
    const { result } = await executeFleetPlan(outcome.plan, { ...execution, store: probeStore, requireExitCode: true });
    if (result.status !== 'completed' || !current()) {
      return { passed: false, summary: `Verification not confirmed. Remaining changes are paused. ${result.summary}` };
    }
    const next = afterVerifiedBatch(plan, recovery);
    store.set(next);
    if (next.status === 'completed') {
      audit?.record(plan.chatSessionId, { ...link, kind: 'plan', status: 'completed', message: 'Final verification passed.' });
      return { passed: true, summary: 'Verification passed. Plan completed without repeating the change.' };
    }
    audit?.record(plan.chatSessionId, { ...link, kind: 'plan', message: `Probe ${probe.id} passed. Remaining changes await fresh approval.` });
    return { passed: true, summary: 'Verification passed. No change was replayed. Wait for the user to request separate approval of the remaining batches.' };
  } finally {
    grants.revokePlan(probe.id);
  }
}
