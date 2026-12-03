/**
 * Live rollouts and the controls over them.
 *
 * A plan rollout runs inside the plan scheduler, which is inside a tool call —
 * so nothing else in that turn can reach it. This registry is the handle the
 * rest of the app holds: the fleet capabilities (pause / resume / abort), the
 * rollout card and the fleet panel all read and drive rollouts through it,
 * including a rollout that belongs to another chat session.
 *
 * Per-machine state and the gate verdicts are delegated to the run store, so a
 * rollout that was interrupted by a restart is still readable afterwards. Only
 * the control state — the abort controller and the pause flag — lives in
 * memory, because it only means something while the rollout is running.
 *
 * The registry is also the rollout's single audit writer (spec.md §3.1): it is
 * the one place that sees every transition, whoever caused it — the scheduler
 * walking a batch, a fleet capability called by the model, or the rollout card
 * clicked by the user. A control raised from outside a turn would otherwise
 * leave no durable trace at all.
 */

import {
  getGlobalAuditLog,
  initGlobalAuditLog,
  type AuditInput,
  type AuditSink,
  type RolloutAuditStatus,
} from '../policy/auditLog';
import {
  FleetRunStore,
  type FleetGateRecord,
  type FleetHostKey,
  type FleetHostPatch,
  type FleetHostRecord,
  type FleetRunRecord,
  type FleetRunStatus,
} from './runStore';
import type { FleetScope } from '../../../../domain/fleetScope';

export type RolloutPhase = FleetRunStatus;

/** The phases a rollout is closed out on; the others are states it passes through. */
export type RolloutEndPhase = Extract<
  RolloutPhase,
  'completed' | 'failed' | 'aborted' | 'rolling_back' | 'rolled_back'
>;

/** Where in the rollout a host task sits — recorded with its audit trail. */
export interface RolloutHostMeta {
  batch?: number;
  canary?: boolean;
}

export type RolloutGateRecord = FleetGateRecord;

export interface RolloutHostInit {
  hostId: string;
  label?: string;
  hostname?: string;
  groupPath?: string;
  stepId?: string;
}

export interface RolloutInit {
  planId: string;
  /** The plan goal — what the run is called in the history. */
  title: string;
  chatSessionId?: string;
  groupPath?: string;
  hosts: readonly RolloutHostInit[];
}

/** What the scheduler holds: the pause gate and the abort signal. */
export interface RolloutControl {
  runId: string;
  /** Aborts when somebody calls `abortRollout` — the scheduler stops at its next boundary. */
  signal: AbortSignal;
  isPaused(): boolean;
  /** Returns at once unless paused; then waits for a resume or an abort. */
  waitWhilePaused(signal?: AbortSignal): Promise<void>;
}

export interface RolloutSnapshot {
  runId: string;
  planId: string;
  title: string;
  chatSessionId?: string;
  groupPath?: string;
  /** The environments this rollout touched — the top-level groups it ran in. */
  scopePaths: string[];
  phase: RolloutPhase;
  startedAt: number;
  updatedAt: number;
  hosts: FleetRunRecord['hosts'];
  gates: RolloutGateRecord[];
  /** True while the scheduler is still walking this rollout. */
  live: boolean;
}

export interface RolloutActionResult {
  ok: boolean;
  /** Why nothing happened — no such run, or it already finished. */
  reason?: string;
  snapshot?: RolloutSnapshot;
}

/** Only what loses its meaning the moment the scheduler stops walking. */
interface LiveRollout {
  runId: string;
  planId: string;
  chatSessionId?: string;
  controller: AbortController;
  paused: boolean;
  waiters: Array<() => void>;
}

/** The machine an audit record is about, named the way the run record names it. */
function hostTarget(
  host: FleetHostRecord | undefined,
  key: FleetHostKey,
): { target?: { hostId: string; hostname?: string } } {
  const hostId = host?.hostId ?? key.hostId;
  const hostname = host?.hostname;
  return { target: hostname ? { hostId, hostname } : { hostId } };
}

function batchField(meta?: RolloutHostMeta): { batch?: number } {
  return meta?.batch === undefined ? {} : { batch: meta.batch };
}

export interface FleetRolloutRegistryOptions {
  runs?: FleetRunStore;
  now?: () => number;
  /** Injectable for tests; defaults to the app-wide audit log, if the preload exposes one. */
  audit?: AuditSink;
}

export class FleetRolloutRegistry {
  private readonly runs: FleetRunStore;
  private readonly now: () => number;
  private readonly auditSink: AuditSink | undefined;
  private readonly live = new Map<string, LiveRollout>();
  private readonly listeners = new Set<() => void>();

  constructor(options: FleetRolloutRegistryOptions = {}) {
    this.runs = options.runs ?? new FleetRunStore();
    this.now = options.now ?? (() => Date.now());
    this.auditSink = options.audit;
  }

  /** Starts tracking a rollout; the scheduler is handed the control back. */
  begin(init: RolloutInit): RolloutControl {
    const run = this.runs.createRun({
      title: init.title,
      planId: init.planId,
      ...(init.chatSessionId ? { chatSessionId: init.chatSessionId } : {}),
      ...(init.groupPath ? { groupPath: init.groupPath } : {}),
      hosts: init.hosts.map(host => ({
        hostId: host.hostId,
        label: host.label ?? host.hostname ?? host.hostId,
        ...(host.hostname ? { hostname: host.hostname } : {}),
        ...(host.groupPath ? { groupPath: host.groupPath } : {}),
        ...(host.stepId ? { stepId: host.stepId } : {}),
      })),
    });
    const entry: LiveRollout = {
      runId: run.runId,
      planId: init.planId,
      ...(init.chatSessionId ? { chatSessionId: init.chatSessionId } : {}),
      controller: new AbortController(),
      paused: false,
      waiters: [],
    };
    this.live.set(run.runId, entry);
    this.notify();
    const where = run.groupPath ? ` in ${run.groupPath}` : '';
    this.audit(run.runId, 'started', {
      message: `Fleet rollout started on ${run.hosts.length} host(s)${where}.`,
    });

    return {
      runId: run.runId,
      signal: entry.controller.signal,
      isPaused: () => entry.paused,
      waitWhilePaused: (signal?: AbortSignal) => this.waitWhilePaused(entry, signal),
    };
  }

  snapshot(runId: string): RolloutSnapshot | undefined {
    const run = this.runs.getRun(runId);
    if (!run) return undefined;
    return this.toSnapshot(run);
  }

  /** Every run the store holds, newest first, live ones flagged. */
  list(limit?: number): RolloutSnapshot[] {
    const all = this.runs.listRuns().map(run => this.toSnapshot(run));
    return limit === undefined ? all : all.slice(0, Math.max(1, limit));
  }

  /**
   * The runs of one environment, newest first.
   *
   * A scope sees the rollouts that touched it and nothing else: `prod`'s
   * history is not `staging`'s history, and the aggregate scope (`null`) sees
   * every run.
   */
  listInScope(scope: FleetScope): RolloutSnapshot[] {
    return this.runs.listRuns(scope).map(run => this.toSnapshot(run));
  }

  /** The run a caller means: by id, by plan, or the live one for this chat. */
  find(query: { runId?: string; planId?: string; chatSessionId?: string }): RolloutSnapshot | undefined {
    if (query.runId) return this.snapshot(query.runId);
    const runs = this.runs.listRuns();
    if (query.planId) {
      const byPlan = runs.find(run => run.planId === query.planId);
      return byPlan ? this.toSnapshot(byPlan) : undefined;
    }
    // No id given: the rollout this chat is running right now, if any.
    const live = runs.find(run => (
      this.live.has(run.runId)
      && (query.chatSessionId === undefined || run.chatSessionId === query.chatSessionId)
    ));
    return live ? this.toSnapshot(live) : undefined;
  }

  pause(runId: string): RolloutActionResult {
    const entry = this.requireLive(runId);
    if (entry.ok === false) return entry;
    if (entry.value.paused) return { ok: true, snapshot: this.snapshot(runId) };
    entry.value.paused = true;
    this.runs.setRunStatus(runId, 'paused');
    this.notify();
    this.audit(runId, 'paused', {
      message: 'The rollout holds at its next batch boundary; hosts already running finish.',
    });
    return { ok: true, snapshot: this.snapshot(runId) };
  }

  resume(runId: string): RolloutActionResult {
    const entry = this.requireLive(runId);
    if (entry.ok === false) return entry;
    if (!entry.value.paused) return { ok: true, snapshot: this.snapshot(runId) };
    entry.value.paused = false;
    this.runs.setRunStatus(runId, 'running');
    const waiters = entry.value.waiters.splice(0);
    this.notify();
    this.audit(runId, 'resumed', {
      message: 'The rollout continues from the batch boundary it was holding at.',
    });
    for (const wake of waiters) wake();
    return { ok: true, snapshot: this.snapshot(runId) };
  }

  /** Stops the rollout at its next boundary; hosts already changed stay changed. */
  abort(runId: string, reason?: string): RolloutActionResult {
    const entry = this.requireLive(runId);
    if (entry.ok === false) return entry;
    const why = reason ?? 'The rollout was aborted.';
    entry.value.controller.abort(why);
    // A paused rollout has waiters nobody will resume — the abort wakes them.
    entry.value.paused = false;
    const waiters = entry.value.waiters.splice(0);
    this.runs.setRunStatus(runId, 'aborted');
    this.notify();
    this.audit(runId, 'aborted', {
      message: `The rollout stops at its next batch boundary; hosts already changed stay changed. ${why}`,
    });
    for (const wake of waiters) wake();
    return { ok: true, snapshot: this.snapshot(runId) };
  }

  recordHostStart(runId: string, key: FleetHostKey, meta?: RolloutHostMeta): void {
    this.runs.markRunning(runId, key);
    this.notify();
    const host = this.runs.getHost(runId, key);
    this.audit(runId, 'host-start', {
      ...hostTarget(host, key),
      ...batchField(meta),
      ...(host?.stepId ? { stepId: host.stepId } : {}),
      message: `${host?.label ?? key.hostId} started${meta?.canary ? ' as the canary' : ''}.`,
    });
  }

  recordHostEnd(runId: string, key: FleetHostKey, patch: FleetHostPatch, meta?: RolloutHostMeta): void {
    this.runs.recordHost(runId, key, patch);
    this.notify();
    const host = this.runs.getHost(runId, key);
    const succeeded = patch.status === 'succeeded';
    const detail = patch.reason
      ?? (patch.exitCode === undefined || patch.exitCode === null ? '' : `exit code ${patch.exitCode}`);
    this.audit(runId, 'host-end', {
      ...hostTarget(host, key),
      ...batchField(meta),
      ...(host?.stepId ? { stepId: host.stepId } : {}),
      isError: !succeeded,
      ...(patch.durationMs !== undefined ? { durationMs: patch.durationMs } : {}),
      message: `${host?.label ?? key.hostId} ${succeeded ? 'succeeded' : `ended ${patch.status}`}`
        + `${detail ? `: ${detail}` : ''}.`,
    });
  }

  recordGate(runId: string, gate: Omit<RolloutGateRecord, 'at'>): void {
    this.runs.appendGate(runId, { ...gate, at: this.now() });
    this.notify();
    this.audit(runId, gate.passed ? 'gate-passed' : 'gate-failed', {
      stepId: gate.stepId,
      batch: gate.batch,
      isError: !gate.passed,
      message: `The ${gate.kind} gate for batch ${gate.batch} ${gate.passed ? 'passed' : 'failed'}`
        + `${gate.reason ? `: ${gate.reason}` : '.'}`,
    });
  }

  /**
   * Closes the rollout out; the record stays in the history. `rolling_back` is
   * a phase the scheduler ends on: the rollout halted and now waits for the
   * inverse plan the model proposes and the user approves (spec.md §3).
   */
  end(runId: string, phase: RolloutEndPhase): void {
    const entry = this.live.get(runId);
    this.runs.setRunStatus(runId, phase);
    if (entry) {
      // Nobody is left to resume it, and a still-running scheduler must stop.
      entry.paused = false;
      const waiters = entry.waiters.splice(0);
      if (!entry.controller.signal.aborted) entry.controller.abort('The rollout ended.');
      this.live.delete(runId);
      for (const wake of waiters) wake();
    }
    this.notify();
    const hosts = this.runs.getRun(runId)?.hosts ?? [];
    const succeeded = hosts.filter(host => host.status === 'succeeded').length;
    const failed = hosts.filter(host => host.status === 'failed').length;
    this.audit(runId, phase, {
      message: `Rollout ${phase}: ${succeeded} of ${hosts.length} host(s) succeeded`
        + `${failed ? `, ${failed} failed` : ''}.`,
    });
  }

  /** Persisted history, newest first — what the fleet panel lists. */
  history(limit?: number): FleetRunRecord[] {
    const all = this.runs.listRuns();
    return limit === undefined ? all : all.slice(0, Math.max(1, limit));
  }

  /** The persisted history of one environment. */
  historyInScope(scope: FleetScope): FleetRunRecord[] {
    return this.runs.listRuns(scope);
  }

  subscribe(listener: () => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  /**
   * Appends one rollout transition to the durable audit trail. Records are
   * keyed by the chat session that owns the run — a rollout begun without one
   * has no audit file to land in, and so is not recorded.
   */
  private audit(
    runId: string,
    status: RolloutAuditStatus,
    extra?: Omit<AuditInput, 'kind' | 'status' | 'rolloutId'>,
  ): void {
    const run = this.runs.getRun(runId);
    if (!run?.chatSessionId) return;
    const sink = this.auditSink ?? getGlobalAuditLog() ?? initGlobalAuditLog();
    sink?.record(run.chatSessionId, {
      kind: 'rollout',
      rolloutId: runId,
      status,
      ...(run.planId ? { planId: run.planId } : {}),
      ...(run.groupPath ? { groupPath: run.groupPath } : {}),
      ...extra,
    });
  }

  private requireLive(runId: string): { ok: true; value: LiveRollout } | { ok: false; reason: string } {
    const entry = this.live.get(runId);
    if (entry) return { ok: true, value: entry };
    const known = this.runs.getRun(runId);
    return {
      ok: false,
      reason: known
        ? `Rollout ${runId} is not in flight (it is ${known.status}); there is nothing left to control.`
        : `No rollout "${runId}" is known to this app instance — a rollout only lives in the app instance that ran it.`,
    };
  }

  private waitWhilePaused(entry: LiveRollout, signal?: AbortSignal): Promise<void> {
    if (!entry.paused) return Promise.resolve();
    return new Promise<void>((resolve) => {
      const wake = (): void => {
        signal?.removeEventListener('abort', wake);
        entry.controller.signal.removeEventListener('abort', wake);
        resolve();
      };
      entry.waiters.push(wake);
      signal?.addEventListener('abort', wake, { once: true });
      entry.controller.signal.addEventListener('abort', wake, { once: true });
    });
  }

  private toSnapshot(run: FleetRunRecord): RolloutSnapshot {
    const entry = this.live.get(run.runId);
    return {
      runId: run.runId,
      planId: run.planId ?? '',
      title: run.title,
      ...(run.chatSessionId ? { chatSessionId: run.chatSessionId } : {}),
      ...(run.groupPath ? { groupPath: run.groupPath } : {}),
      scopePaths: [...run.scopePaths],
      phase: run.status,
      startedAt: run.createdAt,
      updatedAt: run.updatedAt,
      hosts: run.hosts.map(host => ({ ...host })),
      gates: run.gates.map(gate => ({ ...gate })),
      live: entry !== undefined,
    };
  }

  private notify(): void {
    for (const listener of this.listeners) listener();
  }
}

let registry: FleetRolloutRegistry | undefined;

/** The app-wide registry; created on first use so tests never share one. */
export function getFleetRolloutRegistry(): FleetRolloutRegistry {
  registry ??= new FleetRolloutRegistry();
  return registry;
}

export function setFleetRolloutRegistry(next: FleetRolloutRegistry | undefined): void {
  registry = next;
}
