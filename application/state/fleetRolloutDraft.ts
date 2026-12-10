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
 *
 * A release is a *pipeline*. Each step freezes its own invocation and its own
 * rollout shape -- a config push and a service restart want different cadences
 * -- and the steps are chained by their dependencies. The scheduler already
 * walks steps in dependency-first order, so a pipeline is a composer feature
 * rather than new engine work.
 */

import { generateId } from '../../infrastructure/ai/aiChatStreamingSupport';
import {
  fleetStepArgs,
  fleetStepCapabilityId,
  fleetStepRestore,
  validateFleetPipeline,
  type FleetPipelineError,
  type FleetStepDraft,
} from '../../domain/fleetPipeline';
import type { FleetSelector } from '../../domain/fleetSelector';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';
import {
  clampBatchSize,
  planRolloutBatches,
  validateRolloutShape,
  validateRolloutTargets,
} from '../../infrastructure/ai/harness/orchestration/rollout';
import type {
  HealthCheck,
  OpsPlan,
  PlanStepRestore,
  RolloutFailurePolicy,
  RolloutPolicy,
} from '../../infrastructure/ai/harness/policy/planStore';

/** What the panel collects: a goal, a target, and the steps of the release. */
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
  /**
   * The steps of the release, in the order the operator wrote them.
   *
   * Every step runs on the whole target: the target is what the release is
   * aimed at, and a step that ran on a different set of machines would be a
   * release the operator never asked for.
   */
  steps: FleetStepDraft[];
}

/**
 * Why a draft could not become a plan. Codes rather than sentences, so the
 * panel renders them through i18n; `detail` carries the harness's own wording
 * for a rollout shape the form should have made impossible in the first place.
 */
export type FleetRolloutDraftError =
  | { code: 'goal-required' }
  | { code: 'target-required' }
  | { code: 'target-empty' }
  | { code: 'pipeline-invalid'; errors: FleetPipelineError[] }
  | { code: 'rollout-invalid'; detail: string };

export interface FleetRolloutPlanContext {
  chatSessionId: string;
  /** The target's machines, resolved from the vault when the draft is submitted. */
  targets: readonly FleetTarget[];
  planId?: string;
  now?: () => number;
}

/**
 * The shape of a frozen step, as facts rather than as a sentence.
 *
 * The panel renders these through i18n: a release is composed in the
 * operator's language, while the harness's own one-liner is written for the
 * agent's tools and the chat transcript.
 */
export interface FleetStepShape {
  /** The machines the step runs on. */
  hostCount: number;
  /** The machines released first, by name. */
  canaryLabels: string[];
  strategy: 'all' | 'batch';
  /** How many batches the step walks. */
  batchCount: number;
  /** The largest batch the step releases at once. */
  batchSize: number;
  /** What decides whether a machine is healthy between batches. */
  gateKind: 'none' | 'exit-code' | 'command' | 'ask';
  /** The probe of a 'command' gate. */
  gateCommand: string;
  onFailure: RolloutFailurePolicy;
  /** The backup command, when the step takes one. */
  backupCommand: string;
  /** The restore command, when the step undoes itself. */
  restoreCommand: string;
}

/**
 * The shape of a frozen step.
 *
 * The batches are counted with the harness's own planner, so the number the
 * operator reads before approving is the number the scheduler walks.
 */
export function summarizeFleetStep(
  hosts: readonly string[],
  rollout: RolloutPolicy,
  /** Host id → display name. The plan names machines; the reader wants names. */
  label: (hostId: string) => string,
  /** The step's restore pair, when it has one. */
  restore?: PlanStepRestore,
): FleetStepShape {
  const batches = planRolloutBatches(hosts, rollout);
  const canary = batches.find(batch => batch.canary);
  const check = rollout.healthCheck;
  return {
    hostCount: hosts.length,
    canaryLabels: canary ? canary.hosts.map(host => label(host)) : [],
    strategy: rollout.strategy,
    batchCount: batches.length,
    batchSize: clampBatchSize(rollout.batchSize),
    gateKind: check ? check.kind : 'none',
    gateCommand: check?.kind === 'command' ? check.command ?? '' : '',
    onFailure: rollout.onFailure,
    backupCommand: restore?.backupCommand ?? '',
    restoreCommand: restore?.restoreCommand ?? '',
  };
}

export type FleetRolloutPlanResult =
  | { ok: true; plan: OpsPlan }
  | { ok: false; errors: FleetRolloutDraftError[] };

/**
 * What a draft is, as facts.
 *
 * The panel shows this as a preview, the chat shows it as a card, and the
 * agent reads it as words. They are the same numbers, so they are computed
 * once — a card that disagreed with the panel would be a second answer to the
 * same question.
 */
export interface FleetDraftSummary {
  /** The machines the target resolves to. */
  hostCount: number;
  /** The machines released first, across every step. */
  canaryLabels: string[];
  /** The steps, in order. */
  steps: FleetStepShape[];
}

/**
 * The facts of a draft, without freezing it.
 *
 * The shapes are the harness's own — the batches are counted with the planner
 * that will walk them — so the number the reader sees before the release is
 * the number the scheduler walks.
 */
export function summarizeFleetDraft(
  draft: FleetRolloutDraft,
  targets: readonly FleetTarget[],
): FleetDraftSummary {
  const label = (hostId: string): string => (
    targets.find(target => target.hostId === hostId)?.label ?? hostId
  );
  const steps = draft.steps.map(step => summarizeFleetStep(
    draft.hostIds,
    toRolloutPolicy(step),
    label,
    toPlanRestore(step),
  ));
  return {
    hostCount: targets.length,
    canaryLabels: [...new Set(steps.flatMap(shape => shape.canaryLabels))],
    steps,
  };
}

/**
 * Why a draft could not become a plan.
 *
 * The same verdict everywhere: the panel's preview, the chat's card and the
 * agent's answer all read this, so the three can never disagree about whether
 * a draft is ready.
 */
export function validateFleetDraft(
  draft: FleetRolloutDraft,
  context: { targets: readonly FleetTarget[] },
): FleetRolloutDraftError[] {
  const errors: FleetRolloutDraftError[] = [];
  const goal = draft.goal.trim();
  if (!goal) errors.push({ code: 'goal-required' });
  if (!draft.hostIds.length) errors.push({ code: 'target-required' });

  // The pipeline's own shape: a step with no command, a dependency on a step
  // that is not there. These are the composer's mistakes, not the harness's.
  const pipelineErrors = validateFleetPipeline(draft.steps);
  if (pipelineErrors.length > 0) {
    errors.push({ code: 'pipeline-invalid', errors: pipelineErrors });
  }

  const hosts = context.targets.map(target => target.hostId);
  if (draft.hostIds.length > 0 && context.targets.length === 0) {
    errors.push({ code: 'target-empty' });
  }

  // The shape rules belong to the scheduler, not to the panel: a batch size the
  // planner would clamp or a canary outside the target list is rejected here on
  // the same terms the model's plan_propose is. Skipped for an empty target --
  // every canary is outside it, and 'target-empty' already says all of that.
  if (hosts.length > 0) {
    const shapeErrors: string[] = [];
    for (const step of draft.steps) {
      const rollout = toRolloutPolicy(step);
      shapeErrors.push(
        ...validateRolloutShape(step.id, rollout),
        ...validateRolloutTargets(step.id, rollout, hosts),
      );
    }
    if (shapeErrors.length > 0) {
      errors.push({ code: 'rollout-invalid', detail: shapeErrors.join(' ') });
    }
  }
  return errors;
}

/**
 * The frozen policy of one step.
 *
 * 'all' is a single batch, so a batch size, a canary and a between-batch gate
 * have nothing to act on: freezing them anyway would put a promise on the
 * approval card that the scheduler never keeps. The panel greys those fields
 * out for the same reason.
 */
function toRolloutPolicy(step: FleetStepDraft): RolloutPolicy {
  if (step.strategy !== 'batch') return { strategy: 'all', onFailure: step.onFailure };
  const healthCheck = toHealthCheck(step);
  return {
    strategy: 'batch',
    ...(step.batchSize !== undefined ? { batchSize: step.batchSize } : {}),
    ...(step.canaryHostIds.length ? { canaryHosts: [...step.canaryHostIds] } : {}),
    ...(healthCheck ? { healthCheck } : {}),
    onFailure: step.onFailure,
  };
}

/** The gate of a step; no gate is the absence of one, not a 'none' kind. */
function toHealthCheck(step: FleetStepDraft): HealthCheck | undefined {
  if (step.gateKind === 'none') return undefined;
  if (step.gateKind === 'command') {
    return { kind: 'command', command: step.gateCommand.trim() };
  }
  return { kind: step.gateKind };
}

/**
 * The restore pair the plan freezes.
 *
 * The pair is the operator's own: the backup runs before the change and the
 * restore runs when it failed, and neither is asked of a model. A step whose
 * automatic restore is switched off still freezes the backup — it is a record
 * of what the machine looked like — with an empty restore command, which says
 * "nothing is undone automatically".
 */
function toPlanRestore(step: FleetStepDraft): PlanStepRestore | undefined {
  const restore = fleetStepRestore(step);
  if (!restore) return undefined;
  return {
    backupCommand: restore.backupCommand,
    restoreCommand: restore.restoreCommand,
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
  const errors = validateFleetDraft(draft, context);
  if (errors.length > 0) return { ok: false, errors };

  const goal = draft.goal.trim();
  const hosts = context.targets.map(target => target.hostId);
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
      steps: draft.steps.map(step => {
        const restore = toPlanRestore(step);
        return {
          id: step.id,
          title: step.title.trim(),
          hosts: [...hosts],
          hostLabels: { ...hostLabels },
          ...(group ? { group } : {}),
          status: 'pending',
          dependsOn: [...step.dependsOn],
          invocation: { capabilityId: fleetStepCapabilityId(step), args: fleetStepArgs(step) },
          rollout: toRolloutPolicy(step),
          ...(restore ? { restore } : {}),
        };
      }),
      status: 'awaiting_approval',
      createdAt: now,
      updatedAt: now,
    },
  };
}
