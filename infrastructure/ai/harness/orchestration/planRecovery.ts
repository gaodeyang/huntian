import { healthCheckInvocation, type InspectionTarget, type OpsPlan, type PlanStep } from '../policy/planStore';
import { planRolloutBatches } from './rollout';

export const INTERRUPTED_REASON = '(interrupted)';

export type PlanRecovery =
  | { kind: 'unknown'; stepId: string; targets: string[]; inspection?: { path: string; targets: InspectionTarget[] } }
  | { kind: 'verify'; stepId: string; targets: string[]; remaining: string[] };

export function inspectionPath(step: PlanStep): string | undefined {
  const invocation = step.invocation;
  if (!invocation) return undefined;
  const { capabilityId, args } = invocation;
  const path = capabilityId === 'sftp.upload' ? args.remotePath
    : ['sftp.write', 'sftp.mkdir', 'sftp.chmod'].includes(capabilityId) ? args.path : undefined;
  // A relative path may resolve elsewhere after reconnecting.
  return typeof path === 'string' && path.startsWith('/') && !path.includes('\0') ? path : undefined;
}

function unknownRecovery(step: PlanStep): PlanRecovery {
  const path = inspectionPath(step);
  const attempted = step.recovery?.kind === 'unknown' ? step.recovery.attempted : undefined;
  const valid = path && Array.isArray(attempted) && attempted.length > 0
    && attempted.every(target => target?.hostId && target.hostname && step.hosts.includes(target.host))
    && new Set(attempted.map(target => target.hostId)).size === attempted.length;
  return {
    kind: 'unknown', stepId: step.id, targets: step.hosts,
    ...(valid ? { inspection: { path, targets: attempted } } : {}),
  };
}

export function getPlanRecovery(plan: OpsPlan): PlanRecovery | undefined {
  const failed = plan.steps.filter(step => step.status === 'failed');
  let verification: PlanRecovery | undefined;
  for (const step of failed) {
    // Historical multi-host failures have no reliable per-host replay boundary.
    if (step.statusReason?.includes(INTERRUPTED_REASON) || step.recovery?.kind === 'unknown') return unknownRecovery(step);
    if (step.verifyAfter) {
      const action = plan.steps.find(item => item.id === step.verifyAfter);
      if (failed.length !== 1 || action?.status !== 'done' || step.hosts.length !== 1
        || action.hosts.length !== 1 || step.hosts[0] !== action.hosts[0]
        || step.invocation?.capabilityId !== 'terminal.execute' || typeof step.invocation.args.command !== 'string'
        || !step.dependsOn.includes(action.id)) return unknownRecovery(step);
      return { kind: 'verify', stepId: step.id, targets: step.hosts, remaining: [] };
    }
    if (step.recovery?.kind === 'verify') {
      const batches = planRolloutBatches(step.hosts, step.rollout);
      const index = step.recovery.batch;
      if (failed.length !== 1 || !Number.isInteger(index) || index < 0 || index >= batches.length - 1
        || !healthCheckInvocation(step) || new Set(step.hosts).size !== step.hosts.length) return unknownRecovery(step);
      verification = {
        kind: 'verify', stepId: step.id, targets: batches[index].hosts,
        remaining: batches.slice(index + 1).flatMap(batch => batch.hosts),
      };
    } else if (step.recovery?.kind !== 'retry' && (step.hosts.length > 1 || step.recovery)) return unknownRecovery(step);
  }
  return verification;
}

export function preparePlanReview(plan: OpsPlan): OpsPlan {
  return {
    ...plan, status: 'awaiting_approval', updatedAt: Date.now(),
    steps: plan.steps.map(step => step.status === 'done' || step.status === 'rejected'
      ? step : { ...step, status: 'pending', statusReason: undefined, recovery: undefined }),
  };
}

type Verification = Extract<PlanRecovery, { kind: 'verify' }>;

export function buildProbePlan(plan: OpsPlan, recovery: Verification, title = 'Verify only'): OpsPlan {
  const step = plan.steps.find(item => item.id === recovery.stepId)!;
  return {
    ...plan, id: `probe_${crypto.randomUUID()}`, goal: `${title}: ${plan.goal}`, status: 'awaiting_approval',
    steps: [{ id: step.id, title: `${title}: ${step.title}`, hosts: recovery.targets, hostLabels: step.hostLabels,
      status: 'pending', dependsOn: [], invocation: step.verifyAfter ? step.invocation : healthCheckInvocation(step), rollout: { strategy: 'all', onFailure: 'pause' } }],
  };
}

export function afterVerifiedBatch(plan: OpsPlan, recovery: Verification): OpsPlan {
  if (!recovery.remaining.length) {
    const steps = plan.steps.map(step => step.id === recovery.stepId && step.verifyAfter
      ? { ...step, status: 'done' as const, recovery: undefined, statusReason: undefined } : step);
    const complete = steps.every(step => step.status === 'done' || step.status === 'rejected');
    return { ...plan, steps, updatedAt: Date.now(), status: complete ? 'completed' : 'executing' };
  }
  return {
    ...plan, updatedAt: Date.now(),
    steps: plan.steps.map(step => step.id !== recovery.stepId ? step : {
      ...step, hosts: recovery.remaining, status: 'pending', statusReason: undefined, recovery: undefined,
      rollout: { ...step.rollout!, canaryHosts: [] },
    }),
  };
}

export function recoveryGuidance(recovery: PlanRecovery): string {
  if (recovery.kind === 'unknown' && recovery.inspection) {
    return `Step ${recovery.stepId}: outcome unknown. Do not repeat the write. Only if the user asks, call plan_resume once to request a separately approved read-only metadata check. The check does not resume the plan.`;
  }
  return recovery.kind === 'unknown'
    ? `Step ${recovery.stepId}: outcome unknown. Do not retry, restore or call plan_resume. Ask the user to verify the target and actual state before ending the paused plan and proposing any remaining work.`
    : `Step ${recovery.stepId}: the change ran but its health check failed. plan_resume can only request fresh approval for the probe. Remaining changes require separate approval.`;
}
