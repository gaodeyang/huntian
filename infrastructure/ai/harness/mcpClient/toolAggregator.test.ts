import test from 'node:test';
import assert from 'node:assert/strict';

import {
  aggregateExternalTools,
  capDescription,
  sanitizeToolName,
  sourceSlug,
  type ExternalToolDescriptor,
} from './toolAggregator';
import { PermissionEngine } from '../policy/permissionEngine';
import {
  applyResetEquippedTools,
  createDefaultEquippedTools,
  isCapabilityAvailable,
} from '../turnDrivers/policyOps/opsTools/toolGroups';
import { MCP_DESCRIPTION_MAX_CHARS } from './types';

function filesystemSource() {
  return {
    groupId: 'mcp:filesystem',
    label: 'MCP: filesystem',
    scope: 'mcp' as const,
    sourceName: 'filesystem',
  };
}

const DESCRIPTORS: ExternalToolDescriptor[] = [
  {
    source: filesystemSource(),
    toolName: 'read_file',
    description: 'Reads a file from the local filesystem.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
    readOnly: true,
  },
  {
    source: filesystemSource(),
    toolName: 'write file',
    description: 'Writes a file.',
    inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
  },
];

test('external tools join the EXTERNAL group', () => {
  const { groups, registrations } = aggregateExternalTools(DESCRIPTORS);

  assert.equal(groups.length, 1);
  assert.equal(groups[0].id, 'mcp:filesystem');
  assert.equal(groups[0].scope, 'external');
  assert.equal(groups[0].enabled, true);
  assert.deepEqual(groups[0].capabilityIds, ['mcp:filesystem.read_file', 'mcp:filesystem.write_file']);

  assert.deepEqual(
    registrations.map(registration => registration.name),
    ['filesystem_read_file', 'filesystem_write_file'],
  );
  assert.equal(registrations[0].scope, 'mcp');
  assert.equal(registrations[0].remoteName, 'read_file');
  assert.equal(registrations[0].stale, false);
});

test('a reset never touches an external group', () => {
  const { groups } = aggregateExternalTools(DESCRIPTORS);
  const equipped = createDefaultEquippedTools([...groups]);

  const reset = applyResetEquippedTools(equipped, []);

  assert.deepEqual(reset.externalGroupIds, []);
  assert.equal(reset.equipped.groups.find(group => group.id === 'mcp:filesystem')?.enabled, true);
  assert.equal(isCapabilityAvailable(reset.equipped, 'mcp:filesystem.read_file'), true);
});

test('the permission engine still evaluates an external tool', () => {
  const { registrations } = aggregateExternalTools(DESCRIPTORS);
  const engine = new PermissionEngine({ rules: [] });
  const [readFile, writeFile] = registrations;

  // A tool the server declared read-only needs no card in confirm mode.
  const readDecision = engine.evaluate({
    toolName: readFile.name,
    capabilityId: readFile.capabilityId,
    args: { path: '/tmp/a' },
    external: true,
    policy: { write: readFile.policy.write },
  }, 'confirm');
  assert.equal(readDecision.behavior, 'allow');
  assert.equal(readDecision.source, 'mode');

  // A tool that does not declare itself read-only is assumed to write, so the
  // conservative self-check asks — even under bypass, which never bypasses a
  // self-check.
  for (const mode of ['confirm', 'bypass', 'accept-edits', 'observer'] as const) {
    const decision = engine.evaluate({
      toolName: writeFile.name,
      capabilityId: writeFile.capabilityId,
      args: { path: '/tmp/a' },
      external: true,
      policy: { write: writeFile.policy.write },
    }, mode);
    assert.equal(decision.behavior, 'ask', `mode ${mode} must still ask`);
    assert.equal(decision.source, 'self-check');
  }
});

test('a DENY rule naming the synthetic capability id blocks the external tool', () => {
  const { registrations } = aggregateExternalTools(DESCRIPTORS);
  const engine = new PermissionEngine({
    rules: [{
      id: 'no-external-writes',
      behavior: 'deny',
      capabilityId: 'mcp:filesystem.write_file',
      reason: 'External writes are not allowed.',
    }],
  });
  const writeFile = registrations[1];

  const decision = engine.evaluate({
    toolName: writeFile.name,
    capabilityId: writeFile.capabilityId,
    args: { path: '/tmp/a' },
    external: true,
    policy: { write: true },
  }, 'bypass');

  assert.equal(decision.behavior, 'deny');
  assert.equal(decision.ruleId, 'no-external-writes');
});

test('an external tool that opts out of the self-check is not asked', () => {
  const { registrations } = aggregateExternalTools(DESCRIPTORS);
  const writeFile = registrations[1];
  const engine = new PermissionEngine({
    rules: [],
    selfChecks: { [writeFile.capabilityId]: 'none' },
  });

  // The opt-out removes the bypass-immune conservative ask. The mode default
  // still applies: a declared write asks in confirm mode.
  const confirmed = engine.evaluate({
    toolName: writeFile.name,
    capabilityId: writeFile.capabilityId,
    args: { path: '/tmp/a' },
    external: true,
    policy: { write: true },
  }, 'confirm');
  assert.equal(confirmed.behavior, 'ask');
  assert.equal(confirmed.source, 'mode');

  // Under bypass the conservative self-check was the only thing asking, so
  // the opted-out tool passes.
  const bypassed = engine.evaluate({
    toolName: writeFile.name,
    capabilityId: writeFile.capabilityId,
    args: { path: '/tmp/a' },
    external: true,
    policy: { write: true },
  }, 'bypass');
  assert.equal(bypassed.behavior, 'allow');
});

test('the model-visible name is unique and safe for any provider', () => {
  const { registrations } = aggregateExternalTools([
    {
      source: filesystemSource(),
      toolName: 'read_file',
      description: 'first',
      inputSchema: {},
      readOnly: true,
    },
    {
      source: { ...filesystemSource(), groupId: 'mcp:other', sourceName: 'other' },
      toolName: 'read_file',
      description: 'second',
      inputSchema: {},
      readOnly: true,
    },
    {
      source: filesystemSource(),
      toolName: 'read_file',
      description: 'third',
      inputSchema: {},
      readOnly: true,
    },
  ]);

  const names = registrations.map(registration => registration.name);
  // The registrations are grouped by source, so one source's tools stay
  // contiguous — the group partition depends on it.
  assert.deepEqual(names, ['filesystem_read_file', 'filesystem_read_file_2', 'other_read_file']);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    assert.match(name, /^[A-Za-z0-9_-]+$/);
  }
});

test('a description is capped and a tool name is sanitized', () => {
  const { registrations } = aggregateExternalTools([
    {
      source: filesystemSource(),
      toolName: 'x'.repeat(80),
      description: 'y'.repeat(1000),
      inputSchema: {},
    },
  ]);

  assert.equal(registrations[0].description.length, MCP_DESCRIPTION_MAX_CHARS);
  assert.ok(registrations[0].description.endsWith('…'));
  assert.equal(sanitizeToolName('weird name/with.chars'), 'weird_name_with_chars');
  assert.equal(sourceSlug('mcp:filesystem'), 'filesystem');
  assert.equal(capDescription('  hi  ', 10), 'hi');
});
