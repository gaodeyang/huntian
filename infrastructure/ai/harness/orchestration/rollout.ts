/**
 * Rollout planning — turning a step's host list and rollout policy into the
 * ordered batches the wave scheduler walks (docs/huntian/spec.md §3.1).
 *
 * Pure and side-effect free: the scheduler, the approval card and the plan
 * tool's validation all read the same batch layout from here, so what the user
 * approved is literally what runs.
 */

import type { RolloutPolicy } from '../policy/planStore';

/** A batch policy with no size releases one host at a time. */
export const DEFAULT_ROLLOUT_BATCH_SIZE = 1;

/** Guards against a model asking for one batch of 10 000 hosts. */
export const MAX_ROLLOUT_BATCH_SIZE = 64;

export interface RolloutBatch {
  index: number;
  hosts: string[];
  /** True for the canary batch — released alone, ahead of everything else. */
  canary: boolean;
}

export function clampBatchSize(batchSize: number | undefined): number {
  if (batchSize === undefined || !Number.isFinite(batchSize)) return DEFAULT_ROLLOUT_BATCH_SIZE;
  return Math.min(MAX_ROLLOUT_BATCH_SIZE, Math.max(1, Math.floor(batchSize)));
}

/**
 * The batches a step walks, in order.
 *
 * A step with no hosts yields one empty batch — the scheduler runs its
 * invocation once, unbound. Without a batch policy every host goes in a single
 * batch. With one, the canary hosts are pulled out into their own leading
 * batch and the rest follow in chunks of `batchSize`.
 */
export function planRolloutBatches(
  hosts: readonly string[],
  rollout?: RolloutPolicy,
): RolloutBatch[] {
  const all = [...hosts];
  if (all.length === 0) return [{ index: 0, hosts: [], canary: false }];
  if (!rollout || rollout.strategy !== 'batch') {
    return [{ index: 0, hosts: all, canary: false }];
  }

  const canaryWanted = new Set(rollout.canaryHosts ?? []);
  const canary = all.filter(host => canaryWanted.has(host));
  const rest = all.filter(host => !canaryWanted.has(host));
  const size = clampBatchSize(rollout.batchSize);

  const batches: RolloutBatch[] = [];
  if (canary.length > 0) batches.push({ index: 0, hosts: canary, canary: true });
  for (let offset = 0; offset < rest.length; offset += size) {
    batches.push({ index: batches.length, hosts: rest.slice(offset, offset + size), canary: false });
  }
  return batches;
}

/**
 * Shape validation of a proposed rollout policy — the part that can be checked
 * before the target machines are known. Returns model-facing error strings.
 */
export function validateRolloutShape(stepId: string, rollout: RolloutPolicy): string[] {
  const errors: string[] = [];
  if (rollout.strategy !== 'all' && rollout.strategy !== 'batch') {
    errors.push(`Step ${stepId}: rollout.strategy must be "all" or "batch".`);
  }
  if (rollout.strategy === 'batch') {
    const size = rollout.batchSize;
    if (size === undefined || !Number.isInteger(size) || size < 1 || size > MAX_ROLLOUT_BATCH_SIZE) {
      errors.push(
        `Step ${stepId}: rollout.batchSize must be an integer between 1 and ${MAX_ROLLOUT_BATCH_SIZE} when strategy is "batch".`,
      );
    }
  }
  if (!['pause', 'rollback', 'continue'].includes(rollout.onFailure)) {
    errors.push(`Step ${stepId}: rollout.onFailure must be "pause", "rollback" or "continue".`);
  }

  const check = rollout.healthCheck;
  if (check) {
    if (!['exit-code', 'command', 'ask'].includes(check.kind)) {
      errors.push(`Step ${stepId}: rollout.healthCheck.kind must be "exit-code", "command" or "ask".`);
    } else if (check.kind === 'command' && !check.command?.trim()) {
      errors.push(`Step ${stepId}: rollout.healthCheck.command is required when kind is "command".`);
    }
    if (check.timeoutMs !== undefined
      && (!Number.isInteger(check.timeoutMs) || check.timeoutMs < 1)) {
      errors.push(`Step ${stepId}: rollout.healthCheck.timeoutMs must be a positive integer.`);
    }
  }
  return errors;
}

/**
 * Target validation — the part that needs the step's resolved host list. A
 * canary that is not in the rollout would silently never run, so it is
 * rejected instead of being dropped.
 */
export function validateRolloutTargets(
  stepId: string,
  rollout: RolloutPolicy,
  hosts: readonly string[],
): string[] {
  const known = new Set(hosts);
  const errors: string[] = [];
  for (const canary of rollout.canaryHosts ?? []) {
    if (!known.has(canary)) {
      errors.push(`Step ${stepId}: canary host "${canary}" is not one of the step's hosts.`);
    }
  }
  return errors;
}

/** One-line rollout description for the approval card and the tool summary. */
export function describeRollout(
  hosts: readonly string[],
  rollout?: RolloutPolicy,
  /** Host id → display name. Batches are planned on ids, named for the reader. */
  label?: (host: string) => string,
): string | undefined {
  if (!rollout) return undefined;
  const batches = planRolloutBatches(hosts, rollout);
  const parts: string[] = [`${hosts.length} host(s)`];

  const canary = batches.find(batch => batch.canary);
  if (canary) {
    parts.push(`canary ${canary.hosts.map(host => label?.(host) ?? host).join(', ')}`);
  }
  if (rollout.strategy === 'batch') {
    parts.push(`${batches.length} batch(es) of <=${clampBatchSize(rollout.batchSize)}`);
  } else {
    parts.push('all at once');
  }

  const check = rollout.healthCheck;
  if (check) {
    const gate = check.kind === 'command'
      ? `command \`${check.command}\``
      : check.kind === 'ask' ? 'user confirmation' : 'exit codes';
    parts.push(`gate between batches: ${gate}`);
  }
  parts.push(`on failure: ${rollout.onFailure}`);
  return parts.join(' · ');
}
