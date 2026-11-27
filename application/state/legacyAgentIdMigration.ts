import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';
import {
  STORAGE_KEY_AI_AGENT_MODEL_MAP,
  STORAGE_KEY_AI_AGENT_PROVIDER_MAP,
  STORAGE_KEY_AI_AGENT_THINKING_MAP,
  STORAGE_KEY_AI_DEFAULT_AGENT,
  STORAGE_KEY_AI_SESSIONS,
} from '../../infrastructure/config/storageKeys';
import {
  CURRENT_BUILTIN_AGENT_ID,
  LEGACY_BUILTIN_AGENT_ID,
  migrateLegacyAgentIdRecord,
  migrateLegacySessionAgentIds,
} from '../../domain/aiAgentIdMigration';
import { readLiveSessionsArray } from './aiSessionsBackup';

let didRun = false;

/**
 * One-shot rewrite of pre-cutover storage: the legacy 'catty' builtin agent
 * id becomes 'huntian' in the default-agent selection, the three per-agent
 * maps, and the persisted sessions. Must run before anything reads those keys
 * — both the useAIState initializers and the snapshot prewarm call it first;
 * the guard makes repeat calls no-ops. Disk session backups are normalized
 * at parse time instead (aiSessionsBackup.parseBackupSessions), because they
 * can be restored long after this rewrite ran.
 */
export function runLegacyAgentIdMigrationOnce(): boolean {
  if (didRun) return false;
  didRun = true;
  let didMigrate = false;

  const defaultAgent = localStorageAdapter.readString(STORAGE_KEY_AI_DEFAULT_AGENT);
  if (defaultAgent === LEGACY_BUILTIN_AGENT_ID) {
    localStorageAdapter.writeString(STORAGE_KEY_AI_DEFAULT_AGENT, CURRENT_BUILTIN_AGENT_ID);
    didMigrate = true;
  }

  const recordKeys = [
    STORAGE_KEY_AI_AGENT_MODEL_MAP,
    STORAGE_KEY_AI_AGENT_PROVIDER_MAP,
    STORAGE_KEY_AI_AGENT_THINKING_MAP,
  ] as const;
  for (const key of recordKeys) {
    const record = localStorageAdapter.read<Record<string, string>>(key);
    if (!record) continue;
    const migrated = migrateLegacyAgentIdRecord(record);
    if (migrated.didMigrate) {
      localStorageAdapter.write(key, migrated.record);
      didMigrate = true;
    }
  }

  const sessions = readLiveSessionsArray(localStorageAdapter.readString(STORAGE_KEY_AI_SESSIONS));
  const migratedSessions = migrateLegacySessionAgentIds(sessions);
  if (migratedSessions.didMigrate) {
    localStorageAdapter.writeString(STORAGE_KEY_AI_SESSIONS, JSON.stringify(migratedSessions.sessions));
    didMigrate = true;
  }

  return didMigrate;
}
