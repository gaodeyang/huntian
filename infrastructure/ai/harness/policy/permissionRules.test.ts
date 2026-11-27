import test from 'node:test';
import assert from 'node:assert/strict';

import { BUILTIN_DENY_RULES } from './permissionEngine';
import {
  deleteBuiltinRule,
  detectShadowedRules,
  restoreBuiltinRules,
  ruleMatchesSample,
  sanitizePermissionRules,
} from './permissionRules';

const BUILTIN_IDS = BUILTIN_DENY_RULES.map(rule => rule.id);

// --- sanitize ----------------------------------------------------------------

test('sanitizePermissionRules drops invalid entries and normalizes fields', () => {
  assert.deepEqual(sanitizePermissionRules('nope'), []);
  assert.deepEqual(sanitizePermissionRules(null), []);
  assert.deepEqual(sanitizePermissionRules(undefined), []);

  const raw = [
    null,
    42,
    { behavior: 'maybe' },
    { behavior: 'deny' },
    {
      id: ` ${'x'.repeat(80)} `,
      behavior: 'ask',
      capabilityId: ' terminal.execute ',
      commandPattern: ' systemctl * ',
      target: '   ',
      chatSessionId: ' chat-1 ',
      reason: 'r'.repeat(300),
      priority: 7,
      builtin: true,
      args: { path: '/etc/*', nested: { a: 1 }, flag: true, n: 3, list: [1] },
    },
  ];
  const rules = sanitizePermissionRules(raw);
  assert.equal(rules.length, 2);

  assert.match(rules[0].id, /^grant_/);
  assert.equal(rules[0].behavior, 'deny');
  assert.equal(rules[0].capabilityId, undefined);

  const normalized = rules[1];
  assert.equal(normalized.id, 'x'.repeat(64));
  assert.equal(normalized.behavior, 'ask');
  assert.equal(normalized.capabilityId, 'terminal.execute');
  assert.equal(normalized.commandPattern, 'systemctl *');
  assert.equal(normalized.target, undefined);
  assert.equal(normalized.chatSessionId, 'chat-1');
  assert.equal(normalized.reason, 'r'.repeat(240));
  assert.equal(normalized.priority, 7);
  assert.equal(normalized.builtin, true);
  assert.deepEqual(normalized.args, { path: '/etc/*', flag: true, n: 3 });
});

test('sanitizePermissionRules keeps the host exemptions of a rule', () => {
  const rules = sanitizePermissionRules([
    { behavior: 'deny', target: 'group:prod/web', exceptHosts: ['h1', '  ', 42, ' h2 '] },
    { behavior: 'deny', exceptHosts: [] },
  ]);
  assert.deepEqual(rules[0].exceptHosts, ['h1', 'h2']);
  assert.equal(rules[1].exceptHosts, undefined, 'an empty exemption list is dropped');
});

// --- builtin restoration -------------------------------------------------------

test('restoreBuiltinRules re-adds missing builtins without duplicates', () => {
  const restored = restoreBuiltinRules([]);
  assert.deepEqual(restored.map(rule => rule.id), BUILTIN_IDS);
  assert.ok(restored.every(rule => rule.builtin === true));

  const withFirst = restoreBuiltinRules([BUILTIN_DENY_RULES[0]]);
  assert.equal(withFirst.length, 4);
  assert.equal(withFirst.filter(rule => rule.id === 'builtin-destructive-fs').length, 1);

  const mixed = restoreBuiltinRules([{ id: 'custom', behavior: 'allow' }]);
  assert.equal(mixed.length, 5);
  assert.equal(mixed[0].id, 'custom');
});

test('tombstoned builtins are not restored', () => {
  const restored = restoreBuiltinRules([], { removedBuiltinIds: ['builtin-mkfs'] });
  assert.equal(restored.length, 3);
  assert.ok(!restored.some(rule => rule.id === 'builtin-mkfs'));
});

// --- builtin deletion -------------------------------------------------------------

test('deleteBuiltinRule requires confirmation and a builtin target', () => {
  assert.deepEqual(
    deleteBuiltinRule(BUILTIN_DENY_RULES, 'builtin-mkfs', { confirmed: false }),
    { error: 'not-confirmed' },
  );
  assert.deepEqual(
    deleteBuiltinRule(BUILTIN_DENY_RULES, 'nope', { confirmed: true }),
    { error: 'not-found' },
  );
  assert.deepEqual(
    deleteBuiltinRule([{ id: 'custom', behavior: 'allow' }], 'custom', { confirmed: true }),
    { error: 'not-found' },
  );
});

test('confirmed deletion removes the rule, tombstones the id, and writes an audit record', () => {
  const result = deleteBuiltinRule(BUILTIN_DENY_RULES, 'builtin-mkfs', {
    confirmed: true,
    reason: 'operator decision',
    removedBuiltinIds: ['previously-removed'],
  });
  if ('error' in result) assert.fail(`unexpected error: ${result.error}`);

  assert.equal(result.rules.length, 3);
  assert.ok(!result.rules.some(rule => rule.id === 'builtin-mkfs'));
  assert.deepEqual(result.removedBuiltinIds, ['previously-removed', 'builtin-mkfs']);

  assert.equal(result.auditRecord.action, 'builtin-deny-removed');
  assert.equal(result.auditRecord.ruleId, 'builtin-mkfs');
  assert.equal(result.auditRecord.removedRule.builtin, false);
  assert.equal(result.auditRecord.removedRule.commandPattern, 'mkfs*');
  assert.equal(result.auditRecord.reason, 'operator decision');
  assert.equal(typeof result.auditRecord.at, 'number');

  // The tombstone makes the deletion survive load-time restoration.
  const reloaded = restoreBuiltinRules(result.rules, {
    removedBuiltinIds: result.removedBuiltinIds,
  });
  assert.equal(reloaded.length, 3);
  assert.ok(!reloaded.some(rule => rule.id === 'builtin-mkfs'));
});

// --- conflict detection ----------------------------------------------------------------

test('detectShadowedRules flags lower-priority rules under a broader DENY', () => {
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd1', behavior: 'deny', priority: 10 },
      { id: 'a1', behavior: 'allow', capabilityId: 'terminal.execute' },
    ]),
    [{ ruleId: 'a1', shadowedBy: 'd1' }],
  );
});

test('equal or higher priority is not shadowed', () => {
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd1', behavior: 'deny', priority: 5 },
      { id: 'a1', behavior: 'allow', priority: 5 },
    ]),
    [],
  );
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd1', behavior: 'deny', priority: 1 },
      { id: 'a1', behavior: 'allow', priority: 9 },
    ]),
    [],
  );
});

test('a structurally narrower DENY does not shadow', () => {
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd2', behavior: 'deny', commandPattern: 'rm *', priority: 10 },
      { id: 'a2', behavior: 'allow', capabilityId: 'terminal.execute' },
    ]),
    [],
  );
});

test('capabilityId * counts as broad; denies never flag other denies', () => {
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd3', behavior: 'deny', capabilityId: '*', priority: 5 },
      { id: 'a3', behavior: 'allow', capabilityId: 'terminal.execute' },
      { id: 'd4', behavior: 'deny', capabilityId: 'terminal.execute' },
    ]),
    [{ ruleId: 'a3', shadowedBy: 'd3' }],
  );
});

test('a DENY that exempts a host does not shadow a rule covering that host', () => {
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd5', behavior: 'deny', target: 'group:prod/web', exceptHosts: ['h1'], priority: 10 },
      { id: 'a5', behavior: 'allow', target: 'group:prod/web' },
    ]),
    [],
  );
  // The same exemption on both sides leaves the rule fully shadowed.
  assert.deepEqual(
    detectShadowedRules([
      { id: 'd6', behavior: 'deny', target: 'group:prod/web', exceptHosts: ['h1'], priority: 10 },
      { id: 'a6', behavior: 'allow', target: 'group:prod/web', exceptHosts: ['h1'] },
    ]),
    [{ ruleId: 'a6', shadowedBy: 'd6' }],
  );
});

// --- sample preview -------------------------------------------------------------------

test('ruleMatchesSample previews rule effects for the Settings UI', () => {
  const sample = {
    toolName: 'terminal_execute',
    capabilityId: 'terminal.execute',
    args: { command: 'systemctl stop nginx' },
  };
  assert.ok(ruleMatchesSample({ id: 'r', behavior: 'deny', commandPattern: 'systemctl *' }, sample));
  assert.ok(!ruleMatchesSample({ id: 'r', behavior: 'deny', commandPattern: 'reboot*' }, sample));
});
