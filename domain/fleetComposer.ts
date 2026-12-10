/**
 * The rollout draft: what the operator is composing right now.
 *
 * These types live in the domain rather than in the drawer that edits them
 * because the draft is no longer the drawer's own. The panel, the chat and the
 * agent all read the same draft, and only the domain may be shared by all
 * three — a type that lived in a component could not be imported by the store
 * the chat reads from.
 *
 * The draft is a *form*, not a rule: it has empty fields, and the rule it
 * turns into (`FleetSelector`) is what a release freezes.
 */

import type { FleetStepDraft } from './fleetPipeline';
import { newFleetStepDraft } from './fleetPipeline';
import { fleetSelectorOf, parseTagList, type FleetSelector } from './fleetSelector';

/** The kinds of thing a release can be aimed at. */
export type FleetTargetKind = 'group' | 'cluster' | 'tags' | 'hosts';

export interface FleetComposerDraft {
  goal: string;
  /** Which kind of target the operator picked. */
  targetKind: FleetTargetKind;
  groupPath: string;
  clusterId: string;
  /** Every one of these tags. */
  tagAll: string;
  /** At least one of these tags. */
  tagAny: string;
  /** The machines picked by hand. */
  pickedHostIds: string[];
  /** The machines taken back out of the rule. */
  excludedHostIds: string[];
  /** The steps of the release, in the order the operator wrote them. */
  steps: FleetStepDraft[];
}

export interface FleetComposerMember {
  hostId: string;
  label: string;
  hostname: string;
}

/**
 * A change to the draft.
 *
 * The steps may be given as an updater rather than as a list: a card that
 * wrote the whole list from its own copy would lose an edit made in the same
 * tick, and the draft is the panel's to merge.
 */
export type FleetComposerPatch =
  Partial<Omit<FleetComposerDraft, 'steps'>>
  & { steps?: FleetStepDraft[] | ((current: FleetStepDraft[]) => FleetStepDraft[]) };

export interface FleetComposerPreview {
  ok: boolean;
  /** One line per step: what it does, to how many machines, in what cadence. */
  lines?: readonly string[];
  errors: readonly string[];
}

/**
 * A fresh draft, with one blank step to fill in.
 *
 * The step is created per draft rather than shared: its id is the operator's
 * handle on it, and two drafts must not hand out the same one.
 */
export function newFleetComposerDraft(): FleetComposerDraft {
  return {
    goal: '',
    targetKind: 'group',
    groupPath: '',
    clusterId: '',
    tagAll: '',
    tagAny: '',
    pickedHostIds: [],
    excludedHostIds: [],
    steps: [newFleetStepDraft()],
  };
}

/**
 * Whether the draft says anything yet.
 *
 * A fresh draft is a form with empty fields, and an empty form is not a
 * release the chat should talk about — so the draft card stays out of the
 * conversation until the operator has named a goal, a target or a step.
 */
export function fleetDraftHasContent(draft: FleetComposerDraft): boolean {
  if (draft.goal.trim()) return true;
  if (composerDraftSelector(draft)) return true;
  return draft.steps.some(step => step.title.trim() || step.command.trim());
}

/**
 * The rule the draft names, or null when it names nothing yet.
 *
 * The tags are read as free text and become a set here, exactly as the
 * composer reads them: commas separate them and the same tag written twice
 * counts once.
 */
export function composerDraftSelector(draft: FleetComposerDraft): FleetSelector | null {
  return fleetSelectorOf({
    kind: draft.targetKind,
    groupPath: draft.groupPath,
    clusterId: draft.clusterId,
    tagsAll: parseTagList(draft.tagAll),
    tagsAny: parseTagList(draft.tagAny),
    hostIds: draft.pickedHostIds,
    exceptHostIds: draft.excludedHostIds,
  });
}

/**
 * A draft with a change applied.
 *
 * The steps may be given as an updater rather than as a list: a card that
 * wrote the whole list from its own copy would lose an edit made in the same
 * tick, and the draft is the panel's to merge.
 */
export function applyFleetComposerPatch(
  draft: FleetComposerDraft,
  patch: FleetComposerPatch,
): FleetComposerDraft {
  const { steps, ...rest } = patch;
  return {
    ...draft,
    ...rest,
    ...(steps ? { steps: typeof steps === 'function' ? steps(draft.steps) : steps } : {}),
  };
}
