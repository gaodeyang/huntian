/**
 * The fleet panel's rollout composer, turned into a plan.
 *
 * The panel never executes anything and never grows a second approval step: it
 * writes an `OpsPlan` into the plan store exactly as `plan_propose` would, and
 * the Huntian agent raises it for approval with `plan_resume`. A rollout the
 * user composed in the panel and one the model composed in chat are therefore
 * the same object, approved on the same card and walked by the same scheduler.
 *
 * The target is a *selector* -- a rule, not a list -- but the plan freezes a
 * list. The rule is resolved when the release is composed, and what it
 * resolved to is what the plan names: what the user approves names every
 * machine that will run, so a group that gains a machine, or a tag that gains
 * one, cannot widen an approved rollout behind their back.
 */

import { generateId } from '../../infrastructure/ai/aiChatStreamingSupport';
import type { FleetSelector } from '../../domain/fleetSelector';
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

/** What the panel collects: one command, one target, one rollout shape. */
export interface FleetRolloutDraft {
  goal: string;
  /**
   * The rule the target was picked with. The panel resolves it; the plan
   * freezes the list, not the rule.
   *
   * Absent when the target names nothing yet — a draft with no target is
   * refused before a plan exists.
   */
  selector?: FleetSelector;
  /**
   * The machines the selector picked when the release was composed.
   *
   * The chat resolves the labels for these against the vault when the draft
   * arrives, so the plan names machines that really exist.
   */
  hostIds: string[];
  command: string;
  strategy: 'all' | 'batch';
  batchSize?: number;
  /** Released alone and gated first; every entry must be one of the targets. */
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
  | { code: 'target-required' }
  | { code: 'command-required' }
  | { code: 'target-empty' }
  | { code: 'rollout-invalid'; detail: string };

export interface FleetRolloutPlanContext {
  chatSessionId: string;
  /** The target's machines, resolved from the vault when the draft is submitted. */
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

/**
 * The group a step belongs to, when it belongs to one.
 *
 * Only a group selector names a group. A cluster, a tag set or a hand-picked
 * list is a different kind of target, and naming its group on the step would
 * be a promise the plan does not keep: the step names the machines, and the
 * machines are the release.
 *
 * A group with machines taken out of it does not name the group either. The
 * step's group is a rule that can be expanded, and a rule that would add back
 * the machines the operator excluded is exactly the widening this panel is
 * built to avoid — so the step names its machines and nothing else.
 */
function groupOf(selector: FleetSelector | undefined): string | undefined {
  if (!selector || selector.kind !== 'group') return undefined;
  return selector.groupPath.trim() ? selector.groupPath.trim() : undefined;
}

export function buildFleetRolloutPlan(
  draft: FleetRolloutDraft,
  context: FleetRolloutPlanContext,
): FleetRolloutPlanResult {
  const errors: FleetRolloutDraftError[] = [];
  const goal = draft.goal.trim();
  const command = draft.command.trim();
  if (!goal) errors.push({ code: 'goal-required' });
  if (!draft.hostIds.length) errors.push({ code: 'target-required' });
  if (!command) errors.push({ code: 'command-required' });
  if (draft.hostIds.length > 0 && context.targets.length === 0) {
    errors.push({ code: 'target-empty' });
  }

  const hosts = context.targets.map(target => target.hostId);
  const rollout = toRolloutPolicy(draft);
  // The shape rules belong to the scheduler, not to the panel: a batch size the
  // planner would clamp or a canary outside the target list is rejected here on
  // the same terms the model's plan_propose is. Skipped for an empty target --
  // every canary is outside it, and 'target-empty' already says all of that.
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
  const group = groupOf(draft.selector);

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
        ...(group ? { group } : {}),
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
