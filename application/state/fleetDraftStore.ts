/**
 * The rollout draft, shared by the panel, the chat and the agent.
 *
 * The draft used to live in the fleet panel's `useState`, which made it three
 * things it should not have been: invisible to the conversation, invisible to
 * the agent, and gone the moment the operator left the fleet page — the panel
 * is unmounted when the section is not on screen. It is a module-level store
 * now, so all three read one draft and leaving the page does not lose it.
 *
 * The draft is *intent*, not vault data. It never reaches `host.group`, it is
 * not persisted, and the rollout authorization path never reads it: the plan
 * still freezes an explicit machine list, and the panel still raises the only
 * approval card.
 *
 * The target is resolved in the scope the operator is in, exactly as the panel
 * resolves it. The panel's scope is the environment — a release names machines
 * of one environment — so a card that resolved the rule against the whole vault
 * would count machines the panel would refuse to release. One answer, one
 * scope: the panel pushes the scope, the app pushes the vault.
 */

import { useSyncExternalStore } from 'react';

import {
  applyFleetComposerPatch,
  composerDraftSelector,
  fleetDraftHasContent,
  newFleetComposerDraft,
  type FleetComposerDraft,
  type FleetComposerPatch,
} from '../../domain/fleetComposer';
import {
  describeSelector,
  resolveSelector,
  type FleetSelector,
} from '../../domain/fleetSelector';
import { scopeContainsGroup, scopeView, type FleetScope } from '../../domain/fleetScope';
import type { GroupConfig, Host } from '../../domain/models';
import type { FleetStepDraft } from '../../domain/fleetPipeline';
import { buildFleetTargetsByIds } from '../../infrastructure/ai/harness/fleet/targetRegistry';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';
import type {
  FleetDraftIssue,
  FleetDraftStepView,
  FleetDraftView,
} from '../../infrastructure/ai/harness/fleet/draftRegistry';
import {
  summarizeFleetDraft,
  validateFleetDraft,
  type FleetDraftSummary,
  type FleetRolloutDraft,
  type FleetRolloutDraftError,
} from './fleetRolloutDraft';

/**
 * The vault the draft is resolved against.
 *
 * The whole vault, not a scope: the scope is applied when the draft is
 * resolved, so the app pushes what it owns and the panel pushes where the
 * operator is looking.
 */
export interface FleetDraftContext {
  hosts: readonly Host[];
  customGroups: readonly string[];
  groupConfigs: readonly GroupConfig[];
}

export interface FleetDraftState {
  /** The form the operator is filling in. */
  draft: FleetComposerDraft;
  /** The rule the form names, or null when it names nothing yet. */
  selector: FleetSelector | null;
  /**
   * The rule in the vault's own words.
   *
   * A group is a path, a cluster is its name, a tag set is the tags: the
   * panel's words, so the conversation says what the drawer says.
   */
  targetLabel: string;
  /** The machines the rule resolves to. */
  hostIds: readonly string[];
  /** Those machines, with the names the card shows. */
  targets: readonly FleetTarget[];
  /** The draft as facts: the machine count, the canaries, the step shapes. */
  summary: FleetDraftSummary;
  /** Whether the draft says anything yet. */
  hasContent: boolean;
  /** Whether the draft could become a plan. */
  ready: boolean;
  /** Why it could not. */
  errors: readonly FleetRolloutDraftError[];
  /** When a release was started from this draft. */
  releasedAt: number | null;
  /** When the draft last changed. */
  updatedAt: number;
}

let draft: FleetComposerDraft = newFleetComposerDraft();
let context: FleetDraftContext | undefined;
let scope: FleetScope = null;
let releasedAt: number | null = null;
let updatedAt = 0;

const listeners = new Set<() => void>();

/**
 * The draft as it stands.
 *
 * The rule is resolved in the operator's scope, the machines are looked up by
 * id, and the verdict is the same one the panel's preview runs — so the card
 * in the conversation cannot disagree with the drawer about whether the draft
 * is ready.
 */
function buildSnapshot(): FleetDraftState {
  const selector = composerDraftSelector(draft);
  const scoped = context
    ? scopeView(context.hosts, context.customGroups, scope)
    : { hosts: [] as Host[], groupPaths: [] as string[] };
  const scopedGroupConfigs = context
    ? context.groupConfigs.filter(config => scope === null || scopeContainsGroup(scope, config.path))
    : [];
  const hostIds = selector
    ? resolveSelector(selector, { hosts: scoped.hosts, groupConfigs: scopedGroupConfigs })
    : [];
  const targets = buildFleetTargetsByIds(scoped.hosts, hostIds);
  const targetLabel = selector
    ? describeSelector(selector, { hosts: scoped.hosts, groupConfigs: scopedGroupConfigs })
    : '';
  const rolloutDraft: FleetRolloutDraft = {
    goal: draft.goal,
    ...(selector ? { selector } : {}),
    hostIds,
    steps: draft.steps,
  };
  const errors = validateFleetDraft(rolloutDraft, { targets });
  return {
    draft,
    selector,
    targetLabel,
    hostIds,
    targets,
    summary: summarizeFleetDraft(rolloutDraft, targets),
    hasContent: fleetDraftHasContent(draft),
    ready: errors.length === 0,
    errors,
    releasedAt,
    updatedAt,
  };
}

let snapshot: FleetDraftState = buildSnapshot();

function publish(): void {
  snapshot = buildSnapshot();
  for (const listener of listeners) listener();
}

export function getFleetDraftSnapshot(): FleetDraftState {
  return snapshot;
}

export function subscribeFleetDraft(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFleetDraft(): FleetDraftState {
  return useSyncExternalStore(
    subscribeFleetDraft,
    getFleetDraftSnapshot,
    getFleetDraftSnapshot,
  );
}

/**
 * A change to the draft.
 *
 * The change is a patch: what it does not name is left alone, so "aim this at
 * `prod/web`" does not quietly throw away the steps that were written. An
 * edit also clears the release marker, because a draft that was edited after
 * a release is a new draft and belongs in the conversation again.
 */
export function applyFleetDraftPatch(patch: FleetComposerPatch): void {
  if (!Object.keys(patch).length) return;
  draft = applyFleetComposerPatch(draft, patch);
  releasedAt = null;
  updatedAt = Date.now();
  publish();
}

/** Throws the draft away and starts a new one. */
export function resetFleetDraft(): void {
  draft = newFleetComposerDraft();
  releasedAt = null;
  updatedAt = Date.now();
  publish();
}

/**
 * Marks the draft as released.
 *
 * The conversation shows what is being composed, not what was composed: once
 * the release is under way the rollout card takes over, and the draft steps
 * back until the operator changes it again.
 */
export function markFleetDraftReleased(): void {
  if (releasedAt !== null) return;
  releasedAt = Date.now();
  publish();
}

/** The vault the draft is resolved against. */
export function setFleetDraftContext(next: FleetDraftContext | undefined): void {
  context = next;
  publish();
}

/** The vault the draft is resolved against, for the callers that need it. */
export function getFleetDraftContext(): FleetDraftContext | undefined {
  return context;
}

/**
 * The draft as the harness sees it.
 *
 * The harness reads the draft from the app's React tree, so this is the seam:
 * the shape crosses out of the store, and the agent never sees a `Host` or a
 * credential.
 */
export function fleetDraftView(): FleetDraftView {
  const state = getFleetDraftSnapshot();
  const steps = state.draft.steps;
  return {
    hasContent: state.hasContent,
    goal: state.draft.goal,
    targetKind: state.draft.targetKind,
    targetLabel: state.targetLabel,
    hostIds: [...state.hostIds],
    hostCount: state.summary.hostCount,
    steps: steps.map((step, index) => fleetDraftStepView(step, index, steps)),
    ready: state.ready,
    issues: fleetDraftIssues(state),
    released: state.releasedAt !== null,
  };
}

/** One step, in the harness's terms. */
function fleetDraftStepView(
  step: FleetStepDraft,
  index: number,
  steps: readonly FleetStepDraft[],
): FleetDraftStepView {
  return {
    number: index + 1,
    id: step.id,
    title: step.title,
    kind: step.kind,
    command: step.command,
    localPath: step.upload.localPath,
    remotePath: step.upload.remotePath,
    strategy: step.strategy,
    batchSize: step.batchSize,
    canaryHostIds: [...step.canaryHostIds],
    gateKind: step.gateKind,
    gateCommand: step.gateCommand,
    onFailure: step.onFailure,
    dependsOn: step.dependsOn
      .map(id => steps.findIndex(other => other.id === id) + 1)
      .filter(number => number > 0),
  };
}

/**
 * What is missing from the draft, as codes.
 *
 * The codes are the harness's own verdict, so the model names the same gap the
 * panel names — the wording differs, the fact does not.
 */
function fleetDraftIssues(state: FleetDraftState): FleetDraftIssue[] {
  const issues: FleetDraftIssue[] = [];
  for (const error of state.errors) {
    if (error.code === 'pipeline-invalid') {
      for (const pipelineError of error.errors) {
        if (pipelineError.code === 'no-steps') {
          issues.push({ code: pipelineError.code });
          continue;
        }
        if (pipelineError.code === 'dependency-cycle') {
          const numbers = pipelineError.stepIds
            .map(id => state.draft.steps.findIndex(step => step.id === id) + 1)
            .filter(number => number > 0);
          issues.push({
            code: pipelineError.code,
            ...(numbers.length ? { detail: `steps ${numbers.join(', ')}` } : {}),
          });
          continue;
        }
        issues.push({
          code: pipelineError.code,
          stepNumber: state.draft.steps.findIndex(step => step.id === pipelineError.stepId) + 1,
        });
      }
      continue;
    }
    if (error.code === 'rollout-invalid') {
      issues.push({ code: error.code, detail: error.detail });
      continue;
    }
    issues.push({ code: error.code });
  }
  return issues;
}

/** The environment the operator is in. */
export function setFleetDraftScope(next: FleetScope): void {
  scope = next;
  publish();
}

/** Drops the cached snapshot; tests install a fresh vault per case. */
export function _resetFleetDraftStoreForTests(): void {
  listeners.clear();
  draft = newFleetComposerDraft();
  context = undefined;
  scope = null;
  releasedAt = null;
  updatedAt = 0;
  snapshot = buildSnapshot();
}
