/**
 * The `fleet.*` capabilities' local executors.
 *
 * These are renderer-local tools: the catalog gives them a sidebar and a global
 * agent tool name but no rpc method and no mcp tool, because the rollout they
 * read and drive lives in this app instance's registry — another process has no
 * handle on it and nothing to call.
 *
 * Everything here is a thin read/write over the registry. No machine is touched:
 * the only path that changes a host is the plan scheduler replaying an approved
 * step, so the control verbs steer a rollout and the rollback verb reports what
 * would have to be undone.
 */

import {
  parseArchitectureDocument,
  serializeArchitectureDocument,
  type ArchitectureDocumentError,
} from '../../../../domain/architectureDocument';
import type { ArchitectureDeclaration } from '../../../../domain/models/architecture';
import { getArchitectureDocumentWriter } from './architectureRegistry';
import {
  getFleetDraftAccess,
  type FleetDraftIssue,
  type FleetDraftPatchInput,
  type FleetDraftStepInput,
  type FleetDraftView,
} from './draftRegistry';
import {
  getFleetRolloutRegistry,
  type FleetRolloutRegistry,
  type RolloutSnapshot,
} from './rolloutRegistry';
import { getFleetTargetResolver, resolveFleetTargets } from './targetRegistry';
import type { FleetHostStatus, FleetTarget } from './types';

/** Why a fleet tool did nothing — the model gets this instead of a result. */
export interface FleetToolError {
  error: string;
  /** What is wrong with a document, when the document is what went wrong. */
  errors?: ArchitectureDocumentError[];
}

/** Per-host view for the model: no stdout/stderr, which a plan-driven rollout carries with the step's own tool result. */
interface FleetHostView {
  hostId: string;
  label: string;
  stepId?: string;
  status: FleetHostStatus;
  exitCode: number | null;
  durationMs: number;
  reason?: string;
}

export interface FleetTargetsView {
  group: string;
  hostCount: number;
  hosts: FleetTarget[];
  /** Present when the group resolved to nothing. */
  note?: string;
}

export interface FleetRolloutHistoryView {
  rollouts: FleetRolloutBrief[];
}

export interface FleetControlView extends FleetRolloutView {
  ok: true;
  action: 'pause' | 'resume' | 'abort';
}

/** A machine the model has to name in the inverse plan. */
export interface FleetHostRef {
  hostId: string;
  label: string;
}

export interface FleetRollbackView {
  ok: true;
  runId: string;
  planId: string;
  phase: RolloutSnapshot['phase'];
  /** True when this call is what stopped the rollout. */
  stopped: boolean;
  changedHosts: FleetHostRef[];
  inconclusiveHosts: FleetHostRef[];
  nextStep: string;
}

export interface FleetRolloutView {
  runId: string;
  planId: string;
  title: string;
  phase: RolloutSnapshot['phase'];
  live: boolean;
  groupPath?: string;
  startedAt: number;
  updatedAt: number;
  hosts: FleetHostView[];
  gates: RolloutSnapshot['gates'];
  /** Hosts per status, so the model can answer "how far did it get" without counting. */
  counts: Partial<Record<FleetHostStatus, number>>;
}

export interface FleetRolloutBrief {
  runId: string;
  planId: string;
  title: string;
  phase: RolloutSnapshot['phase'];
  live: boolean;
  startedAt: number;
  hostCount: number;
  succeeded: number;
  failed: number;
}

/** One architecture declaration, as the model sees it. */
export interface FleetArchitectureView {
  id: string;
  name: string;
  version: number;
  unitCount: number;
  assetCount: number;
  /** The document itself, so a declaration can be revised rather than started over. */
  yaml: string;
}

export interface FleetArchitectureListView {
  declarations: FleetArchitectureView[];
}

export interface FleetArchitectureSetView {
  ok: true;
  id: string;
  name: string;
  version: number;
  unitCount: number;
  assetCount: number;
}

/** One step of the draft, as the model reads it. */
export interface FleetDraftStepToolView {
  number: number;
  title: string;
  kind: 'command' | 'upload';
  /** kind 'command': the shell command to run. */
  command?: string;
  /** kind 'upload': the file to send and where it lands. */
  localPath?: string;
  remotePath?: string;
  strategy: 'all' | 'batch';
  batchSize: number;
  canaryHostIds: string[];
  gate: 'none' | 'exit-code' | 'command' | 'ask';
  gateCommand?: string;
  onFailure: string;
  /** The positions of the steps that must finish first. */
  dependsOn: number[];
}

/** The draft, as the model reads it. */
export interface FleetDraftToolView {
  /** False while the draft is still an empty form. */
  hasContent: boolean;
  goal: string;
  target: {
    kind: string;
    /** The rule in the vault's own words. */
    label: string;
    hostCount: number;
    hostIds: string[];
  };
  steps: FleetDraftStepToolView[];
  /** Whether the draft could become a plan. */
  ready: boolean;
  /** What is missing, when it is not ready. */
  issues: string[];
  /** True once a release has been started from this draft. */
  released: boolean;
}

/**
 * What each verdict means, in the harness's own words.
 *
 * The panel renders these through the app's translations; the model reads
 * them in the harness's English, which says the same thing in the same order.
 */
const DRAFT_ISSUE_TEXT: Readonly<Record<string, string>> = {
  'goal-required': 'A goal is required.',
  'target-required': 'Pick a target.',
  'target-empty': 'That target holds no machines.',
  'no-steps': 'The release has no steps.',
  'duplicate-step': 'Two steps share the same id.',
  'title-required': 'The step has no name.',
  'command-required': 'A command is required.',
  'upload-required': 'The step has no file to send.',
  'restore-incomplete': 'A restore command needs a backup command to restore from.',
  'restore-required': 'Rolling back automatically needs a restore command.',
  'dependency-self': 'The step waits for itself.',
  'dependency-unknown': 'The step waits for a step that is not in the release.',
  'dependency-cycle': 'The steps wait for each other in a circle.',
  'rollout-invalid': 'The rollout shape was rejected.',
};

function draftIssueText(issue: FleetDraftIssue): string {
  const text = DRAFT_ISSUE_TEXT[issue.code] ?? issue.code;
  const withStep = issue.stepNumber ? `Step ${issue.stepNumber}: ${text}` : text;
  return issue.detail ? `${withStep} ${issue.detail}` : withStep;
}

function draftToolView(view: FleetDraftView): FleetDraftToolView {
  return {
    hasContent: view.hasContent,
    goal: view.goal,
    target: {
      kind: view.targetKind,
      label: view.targetLabel,
      hostCount: view.hostCount,
      hostIds: [...view.hostIds],
    },
    steps: view.steps.map(step => ({
      number: step.number,
      title: step.title,
      kind: step.kind,
      ...(step.kind === 'command'
        ? { command: step.command }
        : { localPath: step.localPath, remotePath: step.remotePath }),
      strategy: step.strategy,
      batchSize: step.batchSize,
      canaryHostIds: [...step.canaryHostIds],
      gate: step.gateKind,
      ...(step.gateKind === 'command' ? { gateCommand: step.gateCommand } : {}),
      onFailure: step.onFailure,
      dependsOn: [...step.dependsOn],
    })),
    ready: view.ready,
    issues: view.issues.map(draftIssueText),
    released: view.released,
  };
}

export interface FleetToolRequest {
  capabilityId: string;
  args: Record<string, unknown>;
  chatSessionId?: string;
  /** Defaults to the app-wide registry. */
  registry?: FleetRolloutRegistry;
}

const NO_ROLLOUT_HINT = 'Pass runId to name a specific rollout;'
  + ' fleet_rollout_status with limit lists the recent ones.';

const FAILED_VERB = { pause: 'paused', resume: 'resumed', abort: 'stopped' } as const;

function text(args: Record<string, unknown>, key: string): string | undefined {
  const value = args[key];
  return typeof value === 'string' && value.trim() ? value.trim() : undefined;
}

function count(args: Record<string, unknown>, key: string): number | undefined {
  const value = args[key];
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : undefined;
}

function countByStatus(hosts: readonly FleetHostView[]): Partial<Record<FleetHostStatus, number>> {
  const counts: Partial<Record<FleetHostStatus, number>> = {};
  for (const host of hosts) counts[host.status] = (counts[host.status] ?? 0) + 1;
  return counts;
}

export function summarizeRollout(snapshot: RolloutSnapshot): FleetRolloutView {
  const hosts = snapshot.hosts.map(host => ({
    hostId: host.hostId,
    label: host.label,
    ...(host.stepId ? { stepId: host.stepId } : {}),
    status: host.status,
    exitCode: host.exitCode,
    durationMs: host.durationMs,
    ...(host.reason ? { reason: host.reason } : {}),
  }));
  return {
    runId: snapshot.runId,
    planId: snapshot.planId,
    title: snapshot.title,
    phase: snapshot.phase,
    live: snapshot.live,
    ...(snapshot.groupPath ? { groupPath: snapshot.groupPath } : {}),
    startedAt: snapshot.startedAt,
    updatedAt: snapshot.updatedAt,
    hosts,
    gates: snapshot.gates.map(gate => ({ ...gate })),
    counts: countByStatus(hosts),
  };
}

function summarizeBriefly(snapshot: RolloutSnapshot): FleetRolloutBrief {
  return {
    runId: snapshot.runId,
    planId: snapshot.planId,
    title: snapshot.title,
    phase: snapshot.phase,
    live: snapshot.live,
    startedAt: snapshot.startedAt,
    hostCount: snapshot.hosts.length,
    succeeded: snapshot.hosts.filter(host => host.status === 'succeeded').length,
    failed: snapshot.hosts.filter(host => host.status === 'failed').length,
  };
}

/** The rollout a control verb means: the one named, or the one this chat is running. */
function resolveRunId(
  registry: FleetRolloutRegistry,
  args: Record<string, unknown>,
  chatSessionId?: string,
): { runId?: string; error?: string } {
  const explicit = text(args, 'runId');
  if (explicit) return { runId: explicit };
  const live = registry.find(chatSessionId ? { chatSessionId } : {});
  if (live) return { runId: live.runId };
  return { error: `No fleet rollout is running${chatSessionId ? ' in this chat' : ''}. ${NO_ROLLOUT_HINT}` };
}

export function executeFleetTargetsResolve(
  args: Record<string, unknown>,
): FleetTargetsView | FleetToolError {
  const group = text(args, 'group');
  if (!group) {
    return { error: 'group is required: the slash-separated host group path, e.g. "prod/web".' };
  }
  if (!getFleetTargetResolver()) {
    return { error: 'Fleet target resolution is unavailable in this environment.' };
  }
  const targets = resolveFleetTargets(group);
  return {
    group,
    hostCount: targets.length,
    hosts: targets,
    ...(targets.length === 0
      ? { note: `No saved host is in "${group}" or its subgroups. vault_hosts_list shows the group paths that do exist.` }
      : {}),
  };
}

/** The architecture declarations the operator keeps, as the model sees them. */
export function executeFleetArchitectureList(): FleetArchitectureListView | FleetToolError {
  const writer = getArchitectureDocumentWriter();
  if (!writer) {
    return { error: 'Architecture documents are unavailable in this environment.' };
  }
  return { declarations: writer.list().map(architectureView) };
}

/**
 * Keeps an architecture document the conversation settled.
 *
 * The document is parsed here, before anything is written: a document with a
 * problem is not kept at all, and the errors come back with the path that
 * holds each one, so the model can fix the document and send it again rather
 * than leaving the operator with half of what was written.
 */
export function executeFleetArchitectureSet(
  args: Record<string, unknown>,
): FleetArchitectureSetView | FleetToolError {
  const yaml = text(args, 'yaml');
  if (!yaml) {
    return { error: 'yaml is required: the architecture document, as YAML.' };
  }
  const writer = getArchitectureDocumentWriter();
  if (!writer) {
    return { error: 'Architecture documents are unavailable in this environment.' };
  }
  const declarationId = text(args, 'declarationId');
  const parsed = parseArchitectureDocument(yaml, declarationId ? { id: declarationId } : {});
  if (parsed.ok === false) {
    return {
      error: `The architecture document has ${parsed.errors.length} problem(s), so nothing was kept.`
        + ' Fix the path each error names and send the document again.',
      errors: parsed.errors,
    };
  }
  const saved = writer.save(parsed.declaration);
  return {
    ok: true,
    id: saved.id,
    name: saved.name,
    version: saved.version,
    unitCount: saved.units.length,
    assetCount: saved.units.reduce((total, unit) => total + unit.assets.length, 0),
  };
}

function architectureView(declaration: ArchitectureDeclaration): FleetArchitectureView {
  return {
    id: declaration.id,
    name: declaration.name,
    version: declaration.version,
    unitCount: declaration.units.length,
    assetCount: declaration.units.reduce((total, unit) => total + unit.assets.length, 0),
    yaml: serializeArchitectureDocument(declaration),
  };
}

/**
 * The draft the operator is composing, as the model reads it.
 *
 * The draft is a form, not a release: nothing here has been approved and
 * nothing here runs. The model reads it to say what the operator is working
 * on, and writes it to help compose the release.
 */
export function executeFleetDraftGet(): FleetDraftToolView | FleetToolError {
  const access = getFleetDraftAccess();
  if (!access) {
    return { error: 'The rollout draft is unavailable in this environment.' };
  }
  const view = access.get();
  if (!view) {
    return { error: 'The rollout draft is unavailable in this environment.' };
  }
  return draftToolView(view);
}

type DraftPatchRead =
  | { ok: true; patch: FleetDraftPatchInput }
  | { ok: false; error: string };

function readStringList(
  args: Record<string, unknown>,
  key: string,
): { ok: true; value?: string[] } | { ok: false; error: string } {
  const value = args[key];
  if (value === undefined) return { ok: true };
  if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
    return { ok: false, error: `${key} must be a list of host ids.` };
  }
  return { ok: true, value: value as string[] };
}

/**
 * The agent's patch, read out of the model's arguments.
 *
 * Everything is checked here, before the app sees it: a field of the wrong
 * shape is a mistake in the call, and the model is told which one rather than
 * being left with a draft that silently kept the old value.
 */
function readDraftPatch(args: Record<string, unknown>): DraftPatchRead {
  const patch: FleetDraftPatchInput = {};

  if (args.goal !== undefined) {
    if (typeof args.goal !== 'string') return { ok: false, error: 'goal must be a string.' };
    patch.goal = args.goal;
  }
  if (args.targetKind !== undefined) {
    if (typeof args.targetKind !== 'string') {
      return { ok: false, error: 'targetKind must be a string.' };
    }
    patch.targetKind = args.targetKind as FleetDraftPatchInput['targetKind'];
  }
  for (const key of ['groupPath', 'clusterId', 'tagAll', 'tagAny'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return { ok: false, error: `${key} must be a string.` };
    patch[key] = value;
  }
  for (const key of ['hostIds', 'exceptHostIds'] as const) {
    const read = readStringList(args, key);
    if (!read.ok) return read;
    if (read.value) patch[key] = read.value;
  }

  if (args.steps !== undefined) {
    if (!Array.isArray(args.steps)) return { ok: false, error: 'steps must be a list of steps.' };
    const steps: FleetDraftStepInput[] = [];
    for (const [index, raw] of args.steps.entries()) {
      const step = readDraftStep(raw, index + 1);
      if (!step.ok) return step;
      steps.push(step.value);
    }
    patch.steps = steps;
  }
  return { ok: true, patch };
}

function readDraftStep(
  raw: unknown,
  number: number,
): { ok: true; value: FleetDraftStepInput } | { ok: false; error: string } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: `Step ${number} must be an object.` };
  }
  const args = raw as Record<string, unknown>;
  const step: FleetDraftStepInput = {};

  for (const key of ['title', 'command', 'localPath', 'remotePath', 'mode', 'gateCommand'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') return { ok: false, error: `Step ${number}: ${key} must be a string.` };
    step[key] = value;
  }
  for (const key of ['kind', 'strategy', 'gateKind', 'onFailure'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (typeof value !== 'string') {
      return { ok: false, error: `Step ${number}: ${key} must be a string.` };
    }
    step[key] = value as FleetDraftStepInput[typeof key];
  }
  for (const key of ['canaryHostIds'] as const) {
    const value = args[key];
    if (value === undefined) continue;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'string')) {
      return { ok: false, error: `Step ${number}: ${key} must be a list of host ids.` };
    }
    step[key] = value as string[];
  }
  if (args.batchSize !== undefined) {
    const value = args.batchSize;
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, error: `Step ${number}: batchSize must be a number.` };
    }
    step.batchSize = Math.floor(value);
  }
  if (args.dependsOn !== undefined) {
    const value = args.dependsOn;
    if (!Array.isArray(value) || value.some(item => typeof item !== 'number')) {
      return { ok: false, error: `Step ${number}: dependsOn must be a list of step numbers.` };
    }
    step.dependsOn = value as number[];
  }
  return { ok: true, value: step };
}

/**
 * Changes the draft.
 *
 * The change is a patch: a field the model does not name is left alone, so
 * "aim this at prod/web" does not throw away the steps that were written. The
 * steps replace the pipeline as a whole — a release is a pipeline, and half of
 * one is not a release the operator can read.
 *
 * Nothing here releases anything. The draft becomes a release when the
 * operator submits it in the fleet panel, and the approval card is the
 * panel's alone.
 */
export function executeFleetDraftSet(
  args: Record<string, unknown>,
): FleetDraftToolView | FleetToolError {
  const access = getFleetDraftAccess();
  if (!access) {
    return { error: 'The rollout draft is unavailable in this environment.' };
  }
  const read = readDraftPatch(args);
  if (!read.ok) return { error: read.error };

  const result = access.set(read.patch);
  if (!result.ok) return { error: result.error };
  return draftToolView(result.view);
}

export function executeFleetRolloutStatus(
  request: FleetToolRequest,
): FleetRolloutView | FleetRolloutHistoryView | FleetToolError {  const registry = request.registry ?? getFleetRolloutRegistry();
  const runId = text(request.args, 'runId');
  const planId = text(request.args, 'planId');
  const limit = count(request.args, 'limit');
  if (!runId && !planId && limit !== undefined) {
    return { rollouts: registry.list(limit).map(summarizeBriefly) };
  }

  const snapshot = registry.find({
    ...(runId ? { runId } : {}),
    ...(planId ? { planId } : {}),
    ...(request.chatSessionId ? { chatSessionId: request.chatSessionId } : {}),
  });
  if (!snapshot) {
    const asked = runId ? `runId "${runId}"` : planId ? `planId "${planId}"` : 'this chat';
    return { error: `No fleet rollout matches ${asked}. ${NO_ROLLOUT_HINT}` };
  }
  return summarizeRollout(snapshot);
}

export function executeFleetRolloutControl(
  action: 'pause' | 'resume' | 'abort',
  request: FleetToolRequest,
): FleetControlView | FleetToolError {
  const registry = request.registry ?? getFleetRolloutRegistry();
  const target = resolveRunId(registry, request.args, request.chatSessionId);
  if (target.error) return { error: target.error };

  const reason = text(request.args, 'reason');
  const result = action === 'abort'
    ? registry.abort(target.runId!, reason)
    : action === 'pause'
      ? registry.pause(target.runId!)
      : registry.resume(target.runId!);
  if (!result.ok || !result.snapshot) {
    return { error: result.reason ?? `The rollout could not be ${FAILED_VERB[action]}.` };
  }
  return { ok: true, action, ...summarizeRollout(result.snapshot) };
}

/**
 * Halts the rollout and reports the machines it already changed. Nothing is
 * undone here: the inverse operations are a new plan the user approves, because
 * a blind reverse replay would clobber whatever changed since.
 */
export function executeFleetRolloutRollback(
  request: FleetToolRequest,
): FleetRollbackView | FleetToolError {
  const registry = request.registry ?? getFleetRolloutRegistry();
  const target = resolveRunId(registry, request.args, request.chatSessionId);
  if (target.error) return { error: target.error };

  const before = registry.snapshot(target.runId!);
  if (!before) {
    return { error: `No rollout "${target.runId}" is known to this app instance. ${NO_ROLLOUT_HINT}` };
  }

  const wasLive = before.live;
  if (wasLive) {
    const stopped = registry.abort(
      before.runId,
      text(request.args, 'reason') ?? 'The rollout was halted so its changes can be rolled back.',
    );
    if (!stopped.ok) return { error: stopped.reason ?? 'The rollout could not be stopped.' };
  }

  const after = registry.snapshot(before.runId) ?? before;
  const name = (host: FleetHostRef): FleetHostRef => ({ hostId: host.hostId, label: host.label });
  const changedHosts = after.hosts.filter(host => host.status === 'succeeded').map(name);
  // A step that ran and exited non-zero may still have changed the machine.
  const inconclusiveHosts = after.hosts
    .filter(host => host.status === 'failed' || host.status === 'running')
    .map(name);

  return {
    ok: true,
    runId: after.runId,
    planId: after.planId,
    phase: after.phase,
    stopped: wasLive,
    changedHosts,
    inconclusiveHosts,
    nextStep: changedHosts.length === 0 && inconclusiveHosts.length === 0
      ? 'No machine ran a step, so there is nothing to undo.'
      : 'Nothing has been undone. Propose the inverse operations for exactly these hosts'
        + ' with plan_propose, so the user approves the rollback like any other plan.',
  };
}

export function executeFleetCapability(request: FleetToolRequest): unknown {
  switch (request.capabilityId) {
    case 'fleet.targets.resolve':
      return executeFleetTargetsResolve(request.args);
    case 'fleet.architecture.list':
      return executeFleetArchitectureList();
    case 'fleet.architecture.set':
      return executeFleetArchitectureSet(request.args);
    case 'fleet.draft.get':
      return executeFleetDraftGet();
    case 'fleet.draft.set':
      return executeFleetDraftSet(request.args);
    case 'fleet.rollout.status':
      return executeFleetRolloutStatus(request);
    case 'fleet.rollout.pause':
    case 'fleet.rollout.resume':
    case 'fleet.rollout.abort':
      return executeFleetRolloutControl(
        request.capabilityId.slice('fleet.rollout.'.length) as 'pause' | 'resume' | 'abort',
        request,
      );
    case 'fleet.rollout.rollback':
      return executeFleetRolloutRollback(request);
    default:
      return { error: `No fleet executor registered for "${request.capabilityId}".` };
  }
}
