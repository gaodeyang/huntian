import { STORAGE_KEY_FLEET_RUNS } from '../../../config/storageKeys';
import { localStorageAdapter } from '../../../persistence/localStorageAdapter';
import { FLEET_UNGROUPED_SCOPE, topLevelGroupPath, type FleetScope } from '../../../../domain/fleetScope';
import type { FleetHostStatus } from './types';

/**
 * The per-machine state of a rollout.
 *
 * The audit log (policy/auditLog.ts) is the immutable event chain; this is
 * the mutable "where did the rollout stand" state. It survives a restart so
 * an interrupted rollout is still readable afterwards.
 */

export type FleetRunStatus =
  | 'running'
  | 'paused'
  | 'rolling_back'
  | 'rolled_back'
  | 'completed'
  | 'failed'
  | 'aborted';

export interface FleetHostRecord {
  hostId: string;
  label: string;
  hostname?: string;
  groupPath?: string;
  /** The plan step that ran on this machine, when the run came from a plan. */
  stepId?: string;
  status: FleetHostStatus;
  exitCode: number | null;
  /**
   * Captured output. A plan-driven rollout leaves these empty: its per-host
   * output travels with the step's tool result and the audit record.
   */
  stdout?: string;
  stderr?: string;
  reason?: string;
  durationMs: number;
  startedAt?: number;
  finishedAt?: number;
}

/** The verdict of the gate between two batches. */
export interface FleetGateRecord {
  stepId: string;
  batch: number;
  kind: 'exit-code' | 'command' | 'ask';
  passed: boolean;
  reason?: string;
  at: number;
}

export interface FleetRunRecord {
  runId: string;
  /** What ran — the plan goal for a rollout. */
  title: string;
  planId?: string;
  chatSessionId?: string;
  groupPath?: string;
  /**
   * The environments this rollout touched — the top-level groups of the
   * machines it ran on. A rollout over one group has exactly one; a rollout
   * over a hand-picked list that crosses environments has several, and it
   * belongs to each of them.
   */
  scopePaths: string[];
  status: FleetRunStatus;
  createdAt: number;
  updatedAt: number;
  hosts: FleetHostRecord[];
  /** Kept with the run so a closed-out rollout still shows why it stopped. */
  gates: FleetGateRecord[];
}

/** Identifies one machine's record; a plan may run the same host in two steps. */
export interface FleetHostKey {
  hostId: string;
  stepId?: string;
}

export interface FleetHostInit {
  hostId: string;
  label: string;
  hostname?: string;
  groupPath?: string;
  stepId?: string;
}

export interface FleetHostPatch {
  status: FleetHostStatus;
  exitCode?: number | null;
  stdout?: string;
  stderr?: string;
  reason?: string;
  durationMs?: number;
  startedAt?: number;
  finishedAt?: number;
}

/** The persistence seam; the default writes through localStorageAdapter. */
export interface FleetRunStorage {
  read(): FleetRunRecord[] | null;
  write(runs: FleetRunRecord[]): void;
}

/** How many rollouts are kept. Older runs fall off the end. */
export const DEFAULT_FLEET_MAX_RUNS = 20;

export function createFleetRunId(now: number): string {
  const random = Math.random().toString(16).slice(2, 10);
  return `run_${now.toString(36)}_${random}`;
}

/**
 * The environments a rollout touched.
 *
 * A machine with no group belongs to no environment, so an absent group path
 * counts as the ungrouped scope rather than being skipped: a rollout over
 * machines the vault says are in no group has still happened somewhere.
 */
function scopePathsOf(
  groupPath: string | undefined,
  hosts: ReadonlyArray<{ groupPath?: string }>,
): string[] {
  const scopes = new Set<string>();
  if (groupPath) scopes.add(topLevelGroupPath(groupPath));
  for (const host of hosts) {
    scopes.add(host.groupPath === undefined
      ? FLEET_UNGROUPED_SCOPE
      : topLevelGroupPath(host.groupPath));
  }
  return Array.from(scopes).sort();
}

function createLocalStorageRunStorage(key: string): FleetRunStorage {
  return {
    read: () => {
      try {
        return localStorageAdapter.read<FleetRunRecord[]>(key);
      } catch {
        // No storage available (a worker or a test process) — the run state
        // simply does not survive, but the rollout still runs.
        return null;
      }
    },
    write: runs => {
      try {
        localStorageAdapter.write(key, runs);
      } catch {
        // A full quota must not abort the rollout.
      }
    },
  };
}

export interface FleetRunStoreOptions {
  storage?: FleetRunStorage;
  storageKey?: string;
  maxRuns?: number;
  now?: () => number;
}

export class FleetRunStore {
  private readonly storage: FleetRunStorage;
  private readonly maxRuns: number;
  private readonly now: () => number;
  private runs: FleetRunRecord[];

  constructor(options: FleetRunStoreOptions = {}) {
    this.storage = options.storage
      ?? createLocalStorageRunStorage(options.storageKey ?? STORAGE_KEY_FLEET_RUNS);
    this.maxRuns = Math.max(1, options.maxRuns ?? DEFAULT_FLEET_MAX_RUNS);
    this.now = options.now ?? (() => Date.now());
    this.runs = this.load();
  }

  private load(): FleetRunRecord[] {
    const raw = this.storage.read();
    if (!Array.isArray(raw)) return [];
    return raw
      .filter(run => run && typeof run.runId === 'string' && Array.isArray(run.hosts))
      // A record written before gates were tracked still describes a run.
      .map(run => (Array.isArray(run.gates) ? run : { ...run, gates: [] }))
      // A record written before the fleet was scoped has no environment of its
      // own: it is read back from the group it ran on, so the old history is
      // not orphaned by the scoping.
      .map(run => (
        Array.isArray(run.scopePaths)
          ? run
          : { ...run, scopePaths: scopePathsOf(run.groupPath, run.hosts) }
      ));
  }

  private persist(): void {
    this.storage.write(this.runs);
  }

  /** Starts a run with one pending record per machine. */
  createRun(init: {
    runId?: string;
    title: string;
    planId?: string;
    chatSessionId?: string;
    groupPath?: string;
    hosts: readonly FleetHostInit[];
  }): FleetRunRecord {
    const createdAt = this.now();
    const record: FleetRunRecord = {
      runId: init.runId ?? createFleetRunId(createdAt),
      title: init.title,
      status: 'running',
      createdAt,
      updatedAt: createdAt,
      hosts: init.hosts.map(host => ({
        hostId: host.hostId,
        label: host.label,
        ...(host.hostname ? { hostname: host.hostname } : {}),
        ...(host.groupPath ? { groupPath: host.groupPath } : {}),
        ...(host.stepId ? { stepId: host.stepId } : {}),
        status: 'pending',
        exitCode: null,
        durationMs: 0,
      })),
      gates: [],
    };
    if (init.planId) record.planId = init.planId;
    if (init.chatSessionId) record.chatSessionId = init.chatSessionId;
    if (init.groupPath) record.groupPath = init.groupPath;
    record.scopePaths = scopePathsOf(init.groupPath, record.hosts);

    this.runs = [record, ...this.runs.filter(run => run.runId !== record.runId)]
      .slice(0, this.maxRuns);
    this.persist();
    return record;
  }

  getRun(runId: string): FleetRunRecord | undefined {
    return this.runs.find(run => run.runId === runId);
  }

  /** One machine's record; a plan may run the same host in two steps. */
  getHost(runId: string, key: FleetHostKey): FleetHostRecord | undefined {
    return this.findHost(runId, key);
  }

  /** Newest first. A scope sees only the rollouts that touched it. */
  listRuns(scope?: FleetScope): FleetRunRecord[] {
    const all = [...this.runs];
    if (scope === undefined || scope === null) return all;
    const target = topLevelGroupPath(scope);
    return all.filter(run => run.scopePaths.includes(target));
  }

  /** Marks a machine as running; the record must already exist. */
  markRunning(runId: string, key: FleetHostKey): void {
    const host = this.findHost(runId, key);
    if (!host) return;
    host.status = 'running';
    host.startedAt = this.now();
    this.touch(runId);
  }

  /** Writes the outcome of one machine and persists the run. */
  recordHost(runId: string, key: FleetHostKey, patch: FleetHostPatch): void {
    const host = this.findHost(runId, key);
    if (!host) return;
    host.status = patch.status;
    if (patch.exitCode !== undefined) host.exitCode = patch.exitCode;
    if (patch.stdout !== undefined) host.stdout = patch.stdout;
    if (patch.stderr !== undefined) host.stderr = patch.stderr;
    if (patch.durationMs !== undefined) host.durationMs = patch.durationMs;
    if (patch.reason) host.reason = patch.reason;
    else delete host.reason;
    if (patch.startedAt !== undefined) host.startedAt = patch.startedAt;
    host.finishedAt = patch.finishedAt ?? this.now();
    this.touch(runId);
  }

  /** Appends a gate verdict. A run nobody knows is ignored, like a host. */
  appendGate(runId: string, gate: FleetGateRecord): void {
    const run = this.getRun(runId);
    if (!run) return;
    run.gates.push(gate);
    this.touch(runId);
  }

  /**
   * Moves the run to a new status. Terminal statuses close it out; 'paused'
   * and 'rolling_back' are states the run passes through and comes back from.
   */
  setRunStatus(runId: string, status: FleetRunStatus): void {
    const run = this.getRun(runId);
    if (!run) return;
    run.status = status;
    this.touch(runId);
  }

  clear(): void {
    this.runs = [];
    this.persist();
  }

  private findHost(runId: string, key: FleetHostKey): FleetHostRecord | undefined {
    return this.getRun(runId)?.hosts.find(host => (
      host.hostId === key.hostId
      && (key.stepId === undefined || host.stepId === key.stepId)
    ));
  }

  private touch(runId: string): void {
    const run = this.getRun(runId);
    if (!run) return;
    run.updatedAt = this.now();
    this.persist();
  }
}
