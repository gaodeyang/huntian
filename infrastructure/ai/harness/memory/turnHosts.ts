/**
 * Turn-host resolution for long-term memory (docs/huntian/huntianAgent.md
 * §write-protocol step 1). The driver owns "which sessions exist"; this module
 * owns the narrowing rules, kept pure so they are testable without a driver:
 *
 * - one session in scope → that host;
 * - several sessions → the single host the session state has actually touched,
 *   when exactly one active host id matches an open session;
 * - otherwise every session stays a candidate and the tool layer refuses to
 *   guess (ambiguous_scope) — narrowing here must never invent a target.
 */

import { resolveTurnEnvironment, type MemoryTurnHost } from './memoryTools';
import type { MemoryInjectionQuery } from './memoryMiddleware';

/** The session fields the memory layer reads (a subset of TerminalSessionInfo). */
export interface MemoryHostSession {
  sessionId: string;
  hostId?: string;
  hostname?: string;
  label?: string;
  remoteIp?: string | null;
  remoteIpSource?: string | null;
  /** The machine's top-level group — the environment its memory belongs to. */
  environment?: string;
}

export function toMemoryHost(session: MemoryHostSession): MemoryTurnHost {
  return {
    sessionId: session.sessionId,
    ...(session.hostId ? { hostId: session.hostId } : {}),
    ...(session.hostname ? { hostname: session.hostname } : {}),
    ...(session.label ? { label: session.label } : {}),
    remoteIp: session.remoteIp ?? null,
    remoteIpSource: session.remoteIpSource ?? null,
    ...(session.environment !== undefined ? { environment: session.environment } : {}),
  };
}

/**
 * The hosts this turn is bound to. `activeHostIds` are the session ids the
 * SessionStateStore has recorded as touched this chat session.
 */
export function resolveTurnMemoryHosts(
  sessions: MemoryHostSession[],
  activeHostIds: string[],
): MemoryTurnHost[] {
  if (sessions.length === 1) return [toMemoryHost(sessions[0])];
  if (activeHostIds.length === 1) {
    const match = sessions.find(session => session.sessionId === activeHostIds[0]);
    if (match) return [toMemoryHost(match)];
  }
  return sessions.map(toMemoryHost);
}

/**
 * The injection lookup for the memory middleware: only a turn resolved to
 * exactly one host gets host-level hints (a multi-host turn injects the user
 * index alone rather than risking the wrong host partition).
 *
 * The environment layer is different: it is shared by every machine of the
 * environment, so a turn whose hosts all sit in one environment gets it even
 * when it spans several machines.
 */
export function buildMemoryInjectionQuery(hosts: MemoryTurnHost[]): MemoryInjectionQuery {
  const environment = resolveTurnEnvironment(hosts);
  if (hosts.length !== 1) {
    return environment !== undefined ? { environment } : {};
  }
  const [host] = hosts;
  return {
    ...(host.remoteIp ? { serverIp: host.remoteIp } : {}),
    ...(host.hostname ? { hostname: host.hostname } : {}),
    ...(host.hostId ? { hostId: host.hostId } : {}),
    ...(environment !== undefined ? { environment } : {}),
  };
}
