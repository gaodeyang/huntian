import { STORAGE_KEY_FLEET_RUNS } from '../../../config/storageKeys';
import { localStorageAdapter } from '../../../persistence/localStorageAdapter';
import type { FleetHostResult, FleetHostStatus, FleetTarget } from './types';

/**
 * The per-machine state of a rollout.
 *
 * The audit log (policy/auditLog.ts) is the immutable event chain; this is
 * the mutable "where did the rollout stand" state. It survives a restart so
 * an interrupted rollout is still readable afterwards.
 */

export type FleetRunStatus = 'running' | 'completed' | 'failed' | 'aborted';

export interface FleetHostRecord {
  hostId: string;
  hostname: string;
  label: string;
  groupPath?: string;
  status: FleetHostStatus;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  reason?: string;
  durationMs: number;
  startedAt?: number;
  finishedAt?: number;
}

export interface FleetRunRecord {
  runId: string;
  chatSessionId?: string;
  groupPath?: string;
  command: string;
  status: FleetRunStatus;
  createdAt: number;
  updatedAt: number;
  hosts: FleetHostRecord[];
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
    return raw.filter(run => run && typeof run.runId === 'string' && Array.isArray(run.hosts));
  }

  private persist(): void {
    this.storage.write(this.runs);
  }

  /** Starts a run with one pending record per target. */
  createRun(init: {
    runId?: string;
    command: string;
    groupPath?: string;
    chatSessionId?: string;
    targets: readonly FleetTarget[];
  }): FleetRunRecord {
    const createdAt = this.now();
    const record: FleetRunRecord = {
      runId: init.runId ?? createFleetRunId(createdAt),
      command: init.command,
      status: 'running',
      createdAt,
      updatedAt: createdAt,
      hosts: init.targets.map(target => ({
        hostId: target.hostId,
        hostname: target.hostname,
        label: target.label,
        ...(target.groupPath ? { groupPath: target.groupPath } : {}),
        status: 'pending',
        exitCode: null,
        stdout: '',
        stderr: '',
        durationMs: 0,
      })),
    };
    if (init.chatSessionId) record.chatSessionId = init.chatSessionId;
    if (init.groupPath) record.groupPath = init.groupPath;

    this.runs = [record, ...this.runs.filter(run => run.runId !== record.runId)]
      .slice(0, this.maxRuns);
    this.persist();
    return record;
  }

  getRun(runId: string): FleetRunRecord | undefined {
    return this.runs.find(run => run.runId === runId);
  }

  /** Newest first. */
  listRuns(): FleetRunRecord[] {
    return [...this.runs];
  }

  /** Marks a host as running; the record must already exist. */
  markRunning(runId: string, hostId: string): void {
    const host = this.findHost(runId, hostId);
    if (!host) return;
    host.status = 'running';
    host.startedAt = this.now();
    this.touch(runId);
  }

  /** Writes the outcome of one machine and persists the run. */
  recordHostResult(runId: string, result: FleetHostResult): void {
    const host = this.findHost(runId, result.hostId);
    if (!host) return;
    host.status = result.status;
    host.exitCode = result.exitCode;
    host.stdout = result.stdout;
    host.stderr = result.stderr;
    host.durationMs = result.durationMs;
    if (result.reason) host.reason = result.reason;
    else delete host.reason;
    if (result.startedAt !== undefined) host.startedAt = result.startedAt;
    host.finishedAt = result.finishedAt ?? this.now();
    this.touch(runId);
  }

  /**
   * Closes the run. A run whose machines all succeeded is 'completed';
   * otherwise the caller decides whether it 'failed' or was 'aborted'.
   */
  finishRun(runId: string, status: FleetRunStatus): void {
    const run = this.getRun(runId);
    if (!run) return;
    run.status = status;
    this.touch(runId);
  }

  clear(): void {
    this.runs = [];
    this.persist();
  }

  private findHost(runId: string, hostId: string): FleetHostRecord | undefined {
    return this.getRun(runId)?.hosts.find(host => host.hostId === hostId);
  }

  private touch(runId: string): void {
    const run = this.getRun(runId);
    if (!run) return;
    run.updatedAt = this.now();
    this.persist();
  }
}
