import { strict as assert } from 'node:assert';
import test from 'node:test';

import {
  CURRENT_BUILTIN_AGENT_ID,
  LEGACY_BUILTIN_AGENT_ID,
  migrateLegacyAgentId,
  migrateLegacyAgentIdRecord,
  migrateLegacySessionAgentIds,
} from './aiAgentIdMigration';

test('migrateLegacyAgentId maps only the legacy id', () => {
  assert.equal(migrateLegacyAgentId(LEGACY_BUILTIN_AGENT_ID), CURRENT_BUILTIN_AGENT_ID);
  assert.equal(migrateLegacyAgentId(CURRENT_BUILTIN_AGENT_ID), CURRENT_BUILTIN_AGENT_ID);
  assert.equal(migrateLegacyAgentId('discovered_codex'), 'discovered_codex');
});

test('migrateLegacyAgentIdRecord re-keys the legacy entry', () => {
  const { record, didMigrate } = migrateLegacyAgentIdRecord({
    [LEGACY_BUILTIN_AGENT_ID]: 'deepseek-chat',
    discovered_codex: 'gpt-5',
  });
  assert.equal(didMigrate, true);
  assert.deepEqual(record, { [CURRENT_BUILTIN_AGENT_ID]: 'deepseek-chat', discovered_codex: 'gpt-5' });
});

test('migrateLegacyAgentIdRecord keeps the current entry when both exist', () => {
  const { record, didMigrate } = migrateLegacyAgentIdRecord({
    [LEGACY_BUILTIN_AGENT_ID]: 'old-model',
    [CURRENT_BUILTIN_AGENT_ID]: 'new-model',
  });
  assert.equal(didMigrate, true);
  assert.deepEqual(record, { [CURRENT_BUILTIN_AGENT_ID]: 'new-model' });
});

test('migrateLegacyAgentIdRecord is a no-op without the legacy key', () => {
  const input = { [CURRENT_BUILTIN_AGENT_ID]: 'new-model' };
  const { record, didMigrate } = migrateLegacyAgentIdRecord(input);
  assert.equal(didMigrate, false);
  assert.equal(record, input);
});

test('migrateLegacySessionAgentIds rewrites session agent ids in place', () => {
  const sessions = [
    { id: 'a', agentId: LEGACY_BUILTIN_AGENT_ID },
    { id: 'b', agentId: 'discovered_codex' },
    { id: 'c', agentId: LEGACY_BUILTIN_AGENT_ID },
  ];
  const { sessions: next, didMigrate } = migrateLegacySessionAgentIds(sessions);
  assert.equal(didMigrate, true);
  assert.deepEqual(next.map(s => s.agentId), [
    CURRENT_BUILTIN_AGENT_ID, 'discovered_codex', CURRENT_BUILTIN_AGENT_ID,
  ]);
  // Originals are untouched.
  assert.equal(sessions[0].agentId, LEGACY_BUILTIN_AGENT_ID);
});

test('migrateLegacySessionAgentIds is a no-op without legacy ids', () => {
  const sessions = [{ id: 'a', agentId: CURRENT_BUILTIN_AGENT_ID }];
  const { sessions: next, didMigrate } = migrateLegacySessionAgentIds(sessions);
  assert.equal(didMigrate, false);
  assert.equal(next, sessions);
  assert.equal(next[0], sessions[0]);
});
