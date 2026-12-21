import { requestInteraction } from '../../shared/interaction/gate';
import { requestPlanApproval } from '../policy/planApproval';
import { invocationHash, OpsPlanStore, sharedPlanGrantStore, type OpsPlan } from '../policy/planStore';
import type { ActingOutcome } from '../middleware/types';
import type { RecheckOptions } from './planRecheck';
import type { PlanRecovery } from './planRecovery';

export interface InspectionEvidence {
  hostId: string;
  kind: 'file' | 'directory' | 'unconfirmed';
  size?: number;
}

type InspectionOptions = Omit<RecheckOptions, 'recovery'> & {
  recovery: Extract<PlanRecovery, { kind: 'unknown' }>;
};

function evidenceFor(hostId: string, result: ActingOutcome): InspectionEvidence {
  const unknown: InspectionEvidence = { hostId, kind: 'unconfirmed' };
  if (result.isError || result.output.type !== 'json') return unknown;
  const data = result.output.value as { ok?: boolean; replayedCompletedResult?: boolean; stat?: {
    type?: string; size?: number; sizeKnown?: boolean;
  } } | null;
  if (data?.ok !== true || data.replayedCompletedResult || !data.stat) return unknown;
  const { type, size, sizeKnown } = data.stat;
  if (type === 'directory') return { hostId, kind: 'directory' };
  if (type !== 'file') return unknown;
  return { hostId, kind: 'file', ...(sizeKnown === true && typeof size === 'number' && Number.isSafeInteger(size) && size >= 0 ? { size } : {}) };
}

/** Stat observes current metadata, not whether a particular write took effect. Never advance the original plan. */
export async function inspectUnknownStep(options: InspectionOptions): Promise<InspectionEvidence[]> {
  const { plan, recovery, approval, store, audit } = options;
  const inspection = recovery.inspection;
  const current = () => options.canProceed() && store.get(plan.chatSessionId) === plan && plan.status === 'executing';
  if (!inspection || !current()) return [];
  const { path, targets } = inspection;
  const id = `inspect_${crypto.randomUUID()}`;
  const title = options.title ?? 'Check remote path (metadata only)';
  const step = {
    id: recovery.stepId, title, status: 'pending' as const, dependsOn: [], hosts: targets.map(t => t.hostId),
    hostLabels: Object.fromEntries(targets.map(t => [t.hostId, `${t.hostname} (${t.hostId})`])),
    invocation: { capabilityId: 'sftp.stat', args: { path } },
  };
  const review: OpsPlan = { ...plan, id, goal: title, status: 'awaiting_approval', steps: [step] };
  const reviews = new OpsPlanStore();
  reviews.set(review);
  const grants = options.grants ?? sharedPlanGrantStore;
  const link = { planId: plan.id, stepId: step.id, turnId: approval.turnId };
  try {
    const answer = await requestPlanApproval(id, {
      planStore: reviews, grants,
      requestInteraction: async request => {
        const reply = await (options.request ?? requestInteraction)({ ...request, metadata: { probeOnly: true } });
        if (!current() || Object.keys(reply.edits ?? {}).length) {
          return { interactionId: request.interactionId, status: 'cancelled', answeredAt: Date.now() };
        }
        return reply;
      },
    }, approval);
    audit?.record(plan.chatSessionId, { ...link, kind: 'approval', message: `Inspection ${id}: ${answer.status} (${answer.plan?.status ?? 'unavailable'})` });
    if (answer.plan?.status !== 'approved' || !current()) return [];
    const execution = await options.execution();
    const live = () => !execution.signal.aborted && current();
    const evidence: InspectionEvidence[] = [];
    try {
      const name = execution.runner.toolNameForCapability('sftp.stat');
      if (!name || !execution.resolveSession) return [];
      for (const target of targets) {
        if (!live()) return [];
        const { hostId, hostname } = target;
        let observation: InspectionEvidence = { hostId, kind: 'unconfirmed' };
        try {
          const session = await execution.resolveSession(hostId, step);
          if (session.sessionId && !session.error && session.hostId === hostId && session.hostname === hostname) {
            const hash = await invocationHash({ ...step.invocation, host: hostId });
            if (!live()) return [];
            const result = await execution.runner.runToolCall({
              toolCallId: `${id}:${crypto.randomUUID()}`, toolName: name, args: { sessionId: session.sessionId, path },
              plan: { planId: id, stepId: step.id, invocationHash: hash },
            }, execution.stepMessages ?? [], 0);
            observation = evidenceFor(hostId, result);
          }
        } catch {
          // A missing file, a denied read and an unreachable machine do not prove a write never happened.
        }
        if (!live()) return [];
        audit?.record(plan.chatSessionId, { ...link, kind: 'plan', target: { hostId }, message: `Inspection ${id}: ${observation.kind}` });
        evidence.push(observation);
      }
    } finally {
      await execution.releaseSessions?.();
    }
    return live() ? evidence : [];
  } finally {
    grants.revokePlan(id);
  }
}
