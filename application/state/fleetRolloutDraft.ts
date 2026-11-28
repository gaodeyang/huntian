/**
 * The fleet panel's rollout composer, turned into a plan.
 *
 * The panel never executes anything and never grows a second approval step: it
 * writes an `OpsPlan` into the plan store exactly as `plan_propose` would, and
 * the Huntian agent raises it for approval with `plan_resume`. A rollout the
 * user composed in the panel and one the model composed in chat are therefore
 * the same object, approved on the same card and walked by the same scheduler.
 *
 * The group is expanded here rather than at execution time — the rule
 * `plan_propose` already follows: what the user approves names every machine
 * that will run, so a later change to the group cannot widen an approved
 * rollout behind their back.
 */

import { generateId } from '../../infrastructure/ai/aiChatStreamingSupport';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';
import {
  validateRolloutShape,
  validateRolloutTargets,
} from '../../infrastructure/ai/harness/orchestration/rollout';
import type {
  HealthCheck,
  OpsPlan,
  RolloutFailurePolicy,
  RolloutPolicy,
} from '../../infrastructure/ai/harness/policy/planStore';

/** The step id a panel-composed rollout uses; the plan has exactly one step. */
export const FLEET_ROLLOUT_STEP_ID = 's1';

/** What a rollout step freezes. The scheduler injects `sessionId` per host. */
export const FLEET_ROLLOUT_CAPABILITY_ID = 'terminal.execute';

/** What the panel collects: one command, one group, one rollout shape. */
export interface FleetRolloutDraft {
  goal: string;
  /** Vault group path, e.g. 'prod/web'. */
  group: string;
  command: string;
  strategy: 'all' | 'batch';
  batchSize?: number;
  /** Released alone and gated first; every entry must be a member of the group. */
  canaryHostIds?: string[];
  healthCheck?: HealthCheck;
  onFailure: RolloutFailurePolicy;
}

/**
 * Why a draft could not become a plan. Codes rather than sentences, so the
 * panel renders them through i18n; `detail` carries the harness's own wording
 * for a rollout shape the form should have made impossible in the first place.
 */
export type FleetRolloutDraftError =
  | { code: 'goal-required' }
  | { code: 'group-required' }
  | { code: 'command-required' }
  | { code: 'group-empty' }
  | { code: 'rollout-invalid'; detail: string };

export interface FleetRolloutPlanContext {
  chatSessionId: string;
  /** The group's members, resolved from the vault when the draft is submitted. */
  targets: readonly FleetTarget[];
  planId?: string;
  now?: () => number;
}

export type FleetRolloutPlanResult =
  | { ok: true; plan: OpsPlan }
  | { ok: false; errors: FleetRolloutDraftError[] };

/**
 * The frozen policy. 'all' is a single batch, so a batch size, a canary and a
 * between-batch gate have nothing to act on: freezing them anyway would put a
 * promise on the approval card that the scheduler never keeps. The panel greys
 * those fields out for the same reason.
 */
function toRolloutPolicy(draft: FleetRolloutDraft): RolloutPolicy {
  if (draft.strategy !== 'batch') return { strategy: 'all', onFailure: draft.onFailure };
  return {
    strategy: 'batch',
    ...(draft.batchSize !== undefined ? { batchSize: draft.batchSize } : {}),
    ...(draft.canaryHostIds?.length ? { canaryHosts: [...draft.canaryHostIds] } : {}),
    ...(draft.healthCheck ? { healthCheck: { ...draft.healthCheck } } : {}),
    onFailure: draft.onFailure,
  };
}

export function buildFleetRolloutPlan(
  draft: FleetRolloutDraft,
  context: FleetRolloutPlanContext,
): FleetRolloutPlanResult {
  const errors: FleetRolloutDraftError[] = [];
  const goal = draft.goal.trim();
  const group = draft.group.trim();
  const command = draft.command.trim();
  if (!goal) errors.push({ code: 'goal-required' });
  if (!group) errors.push({ code: 'group-required' });
  if (!command) errors.push({ code: 'command-required' });
  if (group && context.targets.length === 0) errors.push({ code: 'group-empty' });

  const hosts = context.targets.map(target => target.hostId);
  const rollout = toRolloutPolicy(draft);
  // The shape rules belong to the scheduler, not to the panel: a batch size the
  // planner would clamp or a canary outside the target list is rejected here on
  // the same terms the model's plan_propose is. Skipped for an empty group —
  // every canary is outside it, and 'group-empty' already says all of that.
  if (hosts.length > 0) {
    const shapeErrors = [
      ...validateRolloutShape(FLEET_ROLLOUT_STEP_ID, rollout),
      ...validateRolloutTargets(FLEET_ROLLOUT_STEP_ID, rollout, hosts),
    ];
    if (shapeErrors.length > 0) {
      errors.push({ code: 'rollout-invalid', detail: shapeErrors.join(' ') });
    }
  }
  if (errors.length > 0) return { ok: false, errors };

  const now = (context.now ?? Date.now)();
  const hostLabels: Record<string, string> = {};
  for (const target of context.targets) hostLabels[target.hostId] = target.label;

  return {
    ok: true,
    plan: {
      id: context.planId ?? `plan_${generateId()}`,
      chatSessionId: context.chatSessionId,
      goal,
      steps: [{
        id: FLEET_ROLLOUT_STEP_ID,
        title: goal,
        hosts,
        hostLabels,
        group,
        status: 'pending',
        dependsOn: [],
        invocation: { capabilityId: FLEET_ROLLOUT_CAPABILITY_ID, args: { command } },
        rollout,
      }],
      status: 'awaiting_approval',
      createdAt: now,
      updatedAt: now,
    },
  };
}
