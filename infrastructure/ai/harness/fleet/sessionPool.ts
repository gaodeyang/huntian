import type { FleetHostInfo, FleetHostSource } from './hostSource';
import { Semaphore } from './semaphore';
import type { FleetTarget } from './types';

/** Concurrent dials. The session itself stays open after the dial returns. */
export const DEFAULT_FLEET_MAX_CONCURRENCY = 8;
/** Bounds a single dial. The command timeout is a separate concern. */
export const DEFAULT_FLEET_CONNECT_TIMEOUT_MS = 30_000;

export type FleetAcquireReason =
  | 'unknown-host'
  | 'auth-required'
  | 'unreachable'
  | 'timeout'
  | 'cancelled'
  | 'error';

export interface FleetSessionHandle {
  hostId: string;
  hostname: string;
  label: string;
  sessionId: string;
  /** True when the pool opened the session — the pool must close it. */
  owned: boolean;
}

export type FleetAcquireResult =
  | { ok: true; session: FleetSessionHandle }
  | { ok: false; reason: FleetAcquireReason; message: string };

/** The slice of the bridge the pool needs. */
export interface FleetSessionBridge {
  startSSHSession(options: HuntianSSHOptions): Promise<string>;
  closeSession(sessionId: string): void | Promise<void>;
}

/** What the executor needs from the pool; kept narrow so tests can stub it. */
export interface FleetSessionProvider {
  acquire(target: FleetTarget, options?: { signal?: AbortSignal }): Promise<FleetAcquireResult>;
  /** Closes every session the pool opened. */
  releaseAll?(): Promise<void>;
}

export interface FleetSessionPoolOptions {
  bridge: FleetSessionBridge;
  hostSource: FleetHostSource;
  /** Concurrent dials (default 8). */
  maxConcurrency?: number;
  /** Per-dial timeout in ms (default 30s). */
  connectTimeoutMs?: number;
}

/**
 * Owns the ephemeral SSH sessions a fleet rollout runs on.
 *
 * Invariants:
 *  - A host that already has an open user session is reused, never duplicated.
 *  - Sessions the pool opens are closed by `releaseAll()`, which the caller
 *    must invoke on every exit path (completed, aborted, failed).
 *  - A dial that loses the race against the timeout still closes its session
 *    when it lands, so a slow host cannot leak a connection.
 */
export class FleetSessionPool implements FleetSessionProvider {
  private readonly bridge: FleetSessionBridge;
  private readonly hostSource: FleetHostSource;
  private readonly dials: Semaphore;
  private readonly connectTimeoutMs: number;
  private readonly handles = new Map<string, FleetSessionHandle>();

  constructor(options: FleetSessionPoolOptions) {
    this.bridge = options.bridge;
    this.hostSource = options.hostSource;
    this.dials = new Semaphore(options.maxConcurrency ?? DEFAULT_FLEET_MAX_CONCURRENCY);
    this.connectTimeoutMs = options.connectTimeoutMs ?? DEFAULT_FLEET_CONNECT_TIMEOUT_MS;
  }

  async acquire(
    target: FleetTarget,
    options: { signal?: AbortSignal } = {},
  ): Promise<FleetAcquireResult> {
    const resolution = this.hostSource.resolveHost(target);
    if (resolution.ok === false) {
      return {
        ok: false,
        reason: resolution.reason === 'unknown-host' ? 'unknown-host' : 'error',
        message: resolution.message,
      };
    }
    const host = resolution.host;
    if (host.requiresInteraction) {
      return {
        ok: false,
        reason: 'auth-required',
        message: `Host "${host.label}" needs an interactive MFA prompt, which a headless rollout cannot answer.`,
      };
    }

    const pooled = this.handles.get(host.hostId);
    if (pooled) return { ok: true, session: pooled };

    const reused = this.hostSource.findOpenSession?.(host.hostId);
    if (reused) {
      const handle: FleetSessionHandle = {
        hostId: host.hostId,
        hostname: reused.hostname || host.hostname,
        label: reused.label || host.label,
        sessionId: reused.sessionId,
        owned: false,
      };
      this.handles.set(host.hostId, handle);
      return { ok: true, session: handle };
    }

    if (options.signal?.aborted) {
      return { ok: false, reason: 'cancelled', message: 'The fleet run was aborted.' };
    }

    const release = await this.dials.acquire();
    try {
      const dialed = await this.dial(host, options.signal);
      if (dialed.ok === false) return dialed;
      const handle: FleetSessionHandle = {
        hostId: host.hostId,
        hostname: host.hostname,
        label: host.label,
        sessionId: dialed.sessionId,
        owned: true,
      };
      this.handles.set(host.hostId, handle);
      return { ok: true, session: handle };
    } finally {
      release();
    }
  }

  /** Closes the session the pool opened for one host and forgets it. */
  async release(hostId: string): Promise<void> {
    const handle = this.handles.get(hostId);
    if (!handle) return;
    this.handles.delete(hostId);
    if (handle.owned) await this.closeQuietly(handle.sessionId);
  }

  /**
   * Closes every session the pool opened. The user's own sessions are left
   * alone — the fleet never closes what it did not open.
   */
  async releaseAll(): Promise<void> {
    const handles = [...this.handles.values()];
    this.handles.clear();
    await Promise.all(handles.map(async handle => {
      if (handle.owned) await this.closeQuietly(handle.sessionId);
    }));
  }

  /** The handle the pool currently holds for a host, if any. */
  getHandle(hostId: string): FleetSessionHandle | undefined {
    return this.handles.get(hostId);
  }

  private async dial(
    host: FleetHostInfo,
    signal?: AbortSignal,
  ): Promise<{ ok: true; sessionId: string } | { ok: false; reason: FleetAcquireReason; message: string }> {
    // A headless rollout has no renderer to answer a host-key prompt, and an
    // unknown key must never be auto-accepted — the dial fails instead.
    const options: HuntianSSHOptions = { ...host.sessionOptions, hostKeyUnattended: true };

    const dial = this.bridge.startSSHSession(options).then(
      sessionId => ({ kind: 'ok' as const, sessionId }),
      error => ({ kind: 'failed' as const, error }),
    );

    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ kind: 'timeout' }>(resolve => {
      timer = setTimeout(() => resolve({ kind: 'timeout' }), this.connectTimeoutMs);
    });
    const aborted = signal
      ? new Promise<{ kind: 'cancelled' }>(resolve => {
          if (signal.aborted) { resolve({ kind: 'cancelled' }); return; }
          signal.addEventListener('abort', () => resolve({ kind: 'cancelled' }), { once: true });
        })
      : null;

    try {
      const outcome = await Promise.race([dial, timeout, ...(aborted ? [aborted] : [])]);
      if (outcome.kind === 'ok') return { ok: true, sessionId: outcome.sessionId };
      if (outcome.kind === 'cancelled') {
        return { ok: false, reason: 'cancelled', message: 'The fleet run was aborted.' };
      }
      if (outcome.kind === 'timeout') {
        // The dial may still land after the timeout — close it when it does.
        void dial.then(result => {
          if (result.kind === 'ok') void this.closeQuietly(result.sessionId);
        });
        return {
          ok: false,
          reason: 'timeout',
          message: `Connecting to "${host.label}" timed out after ${this.connectTimeoutMs}ms.`,
        };
      }
      const error = outcome.error;
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, reason: 'unreachable', message: `Could not connect to "${host.label}": ${message}` };
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  private async closeQuietly(sessionId: string): Promise<void> {
    try {
      await this.bridge.closeSession(sessionId);
    } catch {
      // A session that is already gone is not a failure for the rollout.
    }
  }
}
