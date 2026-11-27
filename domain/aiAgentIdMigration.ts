/**
 * One-shot normalization of the legacy builtin agent id ('catty') to the
 * current builtin ('huntian'). Sessions, the default-agent selection, and the
 * per-agent model/provider/thinking maps stored before the Phase 11 cutover
 * still carry the old id; every read and import path funnels through these
 * helpers so the legacy id can never resurface in live state.
 */

export const LEGACY_BUILTIN_AGENT_ID = 'catty';
export const CURRENT_BUILTIN_AGENT_ID = 'huntian';

export function migrateLegacyAgentId(agentId: string): string {
  return agentId === LEGACY_BUILTIN_AGENT_ID ? CURRENT_BUILTIN_AGENT_ID : agentId;
}

/** Re-key the legacy entry; when both ids exist the current entry wins. */
export function migrateLegacyAgentIdRecord(
  record: Record<string, string>,
): { record: Record<string, string>; didMigrate: boolean } {
  if (!Object.prototype.hasOwnProperty.call(record, LEGACY_BUILTIN_AGENT_ID)) {
    return { record, didMigrate: false };
  }
  const hasCurrent = Object.prototype.hasOwnProperty.call(record, CURRENT_BUILTIN_AGENT_ID);
  const next: Record<string, string> = {};
  for (const [key, value] of Object.entries(record)) {
    if (key === LEGACY_BUILTIN_AGENT_ID) {
      if (!hasCurrent) next[CURRENT_BUILTIN_AGENT_ID] = value;
      continue;
    }
    next[key] = value;
  }
  return { record: next, didMigrate: true };
}

export function migrateLegacySessionAgentIds<T extends { agentId?: string }>(
  sessions: T[],
): { sessions: T[]; didMigrate: boolean } {
  let didMigrate = false;
  const next = sessions.map((session) => {
    if (session.agentId !== LEGACY_BUILTIN_AGENT_ID) return session;
    didMigrate = true;
    return { ...session, agentId: CURRENT_BUILTIN_AGENT_ID };
  });
  return didMigrate ? { sessions: next, didMigrate: true } : { sessions, didMigrate: false };
}
