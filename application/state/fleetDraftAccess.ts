/**
 * The draft, as the harness reaches it.
 *
 * The agent composes a release in conversation and the operator finishes it in
 * the fleet panel, so the draft has to be writable from outside the React tree.
 * This is the app's side of that seam: it turns the agent's patch into a
 * composer patch, checks it against the vault, and puts it into the store.
 *
 * Two kinds of refusal, and the difference matters. A *malformed* patch is
 * refused outright — a host id the vault does not have, a gate that probes
 * nothing, a dependency on a step that is not in the release. An *incomplete*
 * draft is not refused: a step with no command is a half-written release, and
 * the operator may be about to write it. The verdict reports it, the same
 * verdict the panel shows.
 */

import {
  applyFleetComposerPatch,
  type FleetComposerDraft,
  type FleetComposerPatch,
} from '../../domain/fleetComposer';
import { newFleetStepDraft, type FleetStepDraft } from '../../domain/fleetPipeline';
import type {
  FleetDraftAccess,
  FleetDraftPatchInput,
  FleetDraftSetResult,
  FleetDraftStepInput,
} from '../../infrastructure/ai/harness/fleet/draftRegistry';
import {
  applyFleetDraftPatch,
  fleetDraftView,
  getFleetDraftContext,
  getFleetDraftSnapshot,
} from './fleetDraftStore';

const TARGET_KINDS = ['group', 'cluster', 'tags', 'hosts'] as const;
const STEP_KINDS = ['command', 'upload'] as const;
const STRATEGIES = ['all', 'batch'] as const;
const GATE_KINDS = ['none', 'exit-code', 'command', 'ask'] as const;
const FAILURE_POLICIES = ['pause', 'rollback', 'continue'] as const;

function isOneOf<T extends string>(value: unknown, allowed: readonly T[]): value is T {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value);
}

/**
 * The target, as the agent's patch changes it.
 *
 * A patch is a patch: a field the agent does not name is left alone. The one
 * exception is the kind of rule — a group, a cluster, a tag set and a hand
 * picked list are four different rules, and keeping the fields of the rule
 * that was replaced would leave the target carrying two rules at once.
 */
function targetPatch(
  patch: FleetDraftPatchInput,
  current: FleetComposerDraft,
): Partial<FleetComposerDraft> {
  const next: Partial<FleetComposerDraft> = {};
  if (patch.targetKind !== undefined && patch.targetKind !== current.targetKind) {
    next.groupPath = '';
    next.clusterId = '';
    next.tagAll = '';
    next.tagAny = '';
    next.pickedHostIds = [];
  }
  if (patch.targetKind !== undefined) next.targetKind = patch.targetKind;
  if (patch.groupPath !== undefined) next.groupPath = patch.groupPath;
  if (patch.clusterId !== undefined) next.clusterId = patch.clusterId;
  if (patch.tagAll !== undefined) next.tagAll = patch.tagAll;
  if (patch.tagAny !== undefined) next.tagAny = patch.tagAny;
  if (patch.hostIds !== undefined) next.pickedHostIds = patch.hostIds;
  if (patch.exceptHostIds !== undefined) next.excludedHostIds = patch.exceptHostIds;
  return next;
}

/** The pipeline, as the agent's steps become it. */
function buildSteps(inputs: FleetDraftStepInput[]): FleetStepDraft[] {
  const steps = inputs.map(input => newFleetStepDraft({
    title: input.title ?? '',
    kind: input.kind ?? 'command',
    command: input.command ?? '',
    upload: {
      localPath: input.localPath ?? '',
      remotePath: input.remotePath ?? '',
      mode: input.mode ?? '',
    },
    strategy: input.strategy ?? 'batch',
    batchSize: input.batchSize ?? 2,
    canaryHostIds: [...(input.canaryHostIds ?? [])],
    gateKind: input.gateKind ?? 'none',
    gateCommand: input.gateCommand ?? '',
    onFailure: input.onFailure ?? 'pause',
  }));
  // The dependencies are named by position, the way the operator counts the
  // steps, and become ids here.
  inputs.forEach((input, index) => {
    const numbers = input.dependsOn ?? [];
    steps[index].dependsOn = numbers
      .map(number => steps[number - 1]?.id)
      .filter((id): id is string => Boolean(id));
  });
  return steps;
}

/**
 * Why the patch is malformed, or null when it is not.
 *
 * The host ids are checked against the vault: an id the vault does not have
 * would silently drop a machine from the release, and the operator would
 * approve a release that is not the one that was asked for.
 */
function malformedReason(
  draft: FleetComposerDraft,
  patch: FleetDraftPatchInput,
): string | null {
  const known = new Set((getFleetDraftContext()?.hosts ?? []).map(host => host.id));

  const unknownIds = (ids: readonly string[]): string[] => (
    ids.filter(id => !known.has(id))
  );

  const picked = unknownIds(draft.pickedHostIds);
  if (picked.length) {
    return `These host ids are not in the vault: ${picked.join(', ')}.`;
  }
  const excluded = unknownIds(draft.excludedHostIds);
  if (excluded.length) {
    return `These excluded host ids are not in the vault: ${excluded.join(', ')}.`;
  }
  for (const [index, step] of draft.steps.entries()) {
    const missing = unknownIds(step.canaryHostIds);
    if (missing.length) {
      return `Step ${index + 1} names canary host ids that are not in the vault: ${missing.join(', ')}.`;
    }
  }

  if (patch.targetKind !== undefined && !isOneOf(patch.targetKind, TARGET_KINDS)) {
    return `"${patch.targetKind}" is not a kind of target. Use one of: ${TARGET_KINDS.join(', ')}.`;
  }
  for (const [index, input] of (patch.steps ?? []).entries()) {
    if (input.kind !== undefined && !isOneOf(input.kind, STEP_KINDS)) {
      return `Step ${index + 1}: "${input.kind}" is not a kind of step. Use one of: ${STEP_KINDS.join(', ')}.`;
    }
    if (input.strategy !== undefined && !isOneOf(input.strategy, STRATEGIES)) {
      return `Step ${index + 1}: "${input.strategy}" is not a rollout strategy. Use one of: ${STRATEGIES.join(', ')}.`;
    }
    if (input.gateKind !== undefined && !isOneOf(input.gateKind, GATE_KINDS)) {
      return `Step ${index + 1}: "${input.gateKind}" is not a kind of gate. Use one of: ${GATE_KINDS.join(', ')}.`;
    }
    if (input.onFailure !== undefined && !isOneOf(input.onFailure, FAILURE_POLICIES)) {
      return `Step ${index + 1}: "${input.onFailure}" is not a failure policy. Use one of: ${FAILURE_POLICIES.join(', ')}.`;
    }
    if (input.strategy === 'batch' && input.batchSize !== undefined && input.batchSize < 1) {
      return `Step ${index + 1}: batchSize must be at least 1.`;
    }
    if (input.gateKind === 'command' && !input.gateCommand?.trim()) {
      return `Step ${index + 1}: a command gate needs the command it probes with.`;
    }
    const count = patch.steps?.length ?? 0;
    for (const number of input.dependsOn ?? []) {
      if (!Number.isInteger(number) || number < 1 || number > count) {
        return `Step ${index + 1}: dependsOn ${number} is not a step of this release.`;
      }
    }
  }
  return null;
}

/** The accessor the harness writes the draft through. */
export function createFleetDraftAccess(): FleetDraftAccess {
  return {
    get: () => fleetDraftView(),
    set: (patch: FleetDraftPatchInput): FleetDraftSetResult => {
      const current = getFleetDraftSnapshot().draft;
      const composerPatch: FleetComposerPatch = {
        ...targetPatch(patch, current),
        ...(patch.goal !== undefined ? { goal: patch.goal } : {}),
        ...(patch.steps !== undefined ? { steps: buildSteps(patch.steps) } : {}),
      };
      if (!Object.keys(composerPatch).length) {
        return { ok: false, error: 'The patch names nothing to change.' };
      }

      let reason: string | null;
      reason = malformedReason(applyFleetComposerPatch(current, composerPatch), patch);
      if (reason) return { ok: false, error: reason };

      applyFleetDraftPatch(composerPatch);
      return { ok: true, view: fleetDraftView() };
    },
  };
}
