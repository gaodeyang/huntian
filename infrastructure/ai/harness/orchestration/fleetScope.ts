/**
 * The sessions a rollout is allowed to touch.
 *
 * A rollout reaches its machines through two kinds of session: the tabs the
 * user already has open, and the headless ones the fleet pool dials as the
 * rollout goes. Both have to be *in scope* for the executor — a call whose
 * session is outside the scope is refused before it runs, and that refusal is
 * what keeps a machine nobody handed over from being reached.
 *
 * So the scope is built once and read at call time: the pool dials machines
 * while the rollout is in flight, and the scope grows with it. A scope frozen
 * at the start of the run would refuse every headless machine it dialed.
 *
 * Both doors into a rollout share this scope: the chat's turn and the fleet
 * panel's plan reach their machines the same way, so a machine behaves the
 * same whichever door opened it.
 */

import type { ExecutorContext } from '../../agentBridge';
import type { FleetSessionHandle, FleetSessionProvider } from '../fleet/sessionPool';

/**
 * What a step gets when the machine could not be given a session.
 *
 * A failure here is a HOST failure: the step fails on that machine and the
 * rest of the fleet carries on. It is never a plan abort.
 */
export interface StepSessionResolution {
  sessionId?: string;
  hostId?: string;
  hostname?: string;
  /** Present when no session could be acquired — becomes the host failure reason. */
  error?: string;
}

export interface FleetSessionScopeOptions {
  /** The user's own open sessions, read at call time — the list moves. */
  openSessions: () => ExecutorContext['sessions'];
  /**
   * The pool that dials the machines nobody has open.
   *
   * Absent (a harness running outside the app) leaves the rollout with the
   * user's own sessions only: a machine nobody has open is then unreachable,
   * and that is a host failure rather than a silent no-op.
   */
  pool: () => FleetSessionProvider | undefined;
  signal: AbortSignal;
}

export interface FleetSessionScope {
  /** Every session in scope: the user's own plus the ones the rollout dialed. */
  sessions(): ExecutorContext['sessions'];
  /**
   * The sessions this rollout dialed, and only those.
   *
   * A caller that already has its own session list (the chat's scoped turn)
   * adds these to it; adding the user's own sessions again would widen the
   * scope the turn was given.
   */
  dialedSessions(): ExecutorContext['sessions'];
  /**
   * The session a step on this machine should run on.
   *
   * An open session wins — the user is already looking at that machine, and
   * dialing a second connection to it would be rude. A machine nobody has open
   * is dialed headlessly, with no tab.
   */
  resolve(host: string): Promise<StepSessionResolution>;
  /** Closes what the rollout dialed. The user's own sessions are never touched. */
  releaseAll(): Promise<void>;
}

/**
 * Builds the scope a rollout runs in.
 *
 * The pool is created on first use and kept, so the scope releases exactly
 * the connections it opened — and only those.
 */
export function createFleetSessionScope(options: FleetSessionScopeOptions): FleetSessionScope {
  const dialed = new Map<string, FleetSessionHandle>();
  let provider: FleetSessionProvider | undefined;

  const pool = (): FleetSessionProvider | undefined => {
    if (provider) return provider;
    provider = options.pool();
    return provider;
  };

  const dialedSessions = (): ExecutorContext['sessions'] =>
    [...dialed.values()].map(handle => ({
      sessionId: handle.sessionId,
      hostId: handle.hostId,
      hostname: handle.hostname,
      label: handle.label,
      protocol: 'ssh',
      connected: true,
    }));

  const sessions = (): ExecutorContext['sessions'] => [
    ...options.openSessions(),
    ...dialedSessions(),
  ];

  const resolve = async (host: string): Promise<StepSessionResolution> => {
    const open = options.openSessions();
    const exact = open.filter(session => session.sessionId === host || session.hostId === host);
    const candidates = exact.length ? exact : open.filter(session => session.hostname === host || session.label === host);
    if (new Set(candidates.map(session => session.hostId || session.sessionId)).size > 1
      || new Set(candidates.map(session => session.hostname)).size > 1) {
      return { error: 'Ambiguous target: select a unique host or session ID.' };
    }
    const match = candidates.find(session => session.connected) ?? candidates[0];
    if (match) {
      if (!match.connected) return { error: `session for ${host} is disconnected` };
      return { sessionId: match.sessionId, hostId: match.hostId, hostname: match.hostname };
    }
    const sessions = pool();
    if (!sessions) return { error: `no open terminal session for ${host}` };
    const acquired = await sessions.acquire(
      { hostId: host, hostname: host, label: host },
      { signal: options.signal },
    );
    if (acquired.ok === false) return { error: acquired.message };
    dialed.set(acquired.session.sessionId, acquired.session);
    const { sessionId, hostId, hostname } = acquired.session;
    return { sessionId, hostId, hostname };
  };

  const releaseAll = async (): Promise<void> => {
    dialed.clear();
    await pool()?.releaseAll?.();
  };

  return { sessions, dialedSessions, resolve, releaseAll };
}
