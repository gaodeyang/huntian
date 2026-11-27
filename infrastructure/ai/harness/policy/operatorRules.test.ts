import test from 'node:test';
import assert from 'node:assert/strict';

import { huntianBridge } from '../../../services/huntianBridge';
import {
  _resetOperatorRuleCacheForTests,
  createOperatorPermissionEngine,
  loadOperatorRules,
} from './operatorRules';

function stubBridge(load: () => Promise<unknown>): void {
  huntianBridge.get = () => ({ huntianPolicyLoad: load } as never) as never;
}

function withStub<T>(load: () => Promise<unknown>, run: () => Promise<T>): Promise<T> {
  const original = huntianBridge.get;
  _resetOperatorRuleCacheForTests();
  stubBridge(load);
  return run().finally(() => {
    huntianBridge.get = original;
    _resetOperatorRuleCacheForTests();
  });
}

test('the operator rule set is read from the bridge and sanitized', async () => {
  await withStub(
    async () => ({
      ok: true,
      rules: [
        { id: 'deny-prod', behavior: 'deny', target: 'group:prod/web', reason: 'no prod writes' },
        { id: 'bad', behavior: 'nonsense' },
      ],
      removedBuiltins: [],
    }),
    async () => {
      const ruleSet = await loadOperatorRules();
      assert.equal(ruleSet.degraded, false);
      const ids = ruleSet.rules.map(rule => rule.id);
      assert.ok(ids.includes('deny-prod'));
      assert.ok(!ids.includes('bad'), 'invalid behavior dropped');
      // The shipped builtin DENY set is restored alongside the operator rules.
      assert.equal(ruleSet.rules.length, 5);
    },
  );
});

test('a tombstoned builtin is not restored', async () => {
  await withStub(
    async () => ({
      ok: true,
      rules: [{ id: 'custom', behavior: 'allow', capabilityId: 'terminal.execute' }],
      removedBuiltins: ['builtin-mkfs'],
    }),
    async () => {
      const ruleSet = await loadOperatorRules();
      const ids = ruleSet.rules.map(rule => rule.id);
      assert.ok(!ids.includes('builtin-mkfs'), 'tombstoned builtin stays gone');
      assert.ok(ids.includes('builtin-destructive-fs'));
    },
  );
});

test('an unreadable rule file degrades to the builtin set, never to no rules', async () => {
  await withStub(
    async () => { throw new Error('bridge is gone'); },
    async () => {
      const ruleSet = await loadOperatorRules();
      assert.equal(ruleSet.degraded, true);
      assert.equal(ruleSet.rules.length, 4);
      assert.ok(ruleSet.rules.every(rule => rule.behavior === 'deny' && rule.builtin === true));
    },
  );
});

test('a missing bridge degrades to the builtin set', async () => {
  const original = huntianBridge.get;
  _resetOperatorRuleCacheForTests();
  huntianBridge.get = () => undefined as never;
  try {
    const ruleSet = await loadOperatorRules();
    assert.equal(ruleSet.degraded, true);
    assert.equal(ruleSet.rules.length, 4);
  } finally {
    huntianBridge.get = original;
    _resetOperatorRuleCacheForTests();
  }
});

test('REGRESSION: a rule written on disk actually blocks the call', async () => {
  await withStub(
    async () => ({
      ok: true,
      rules: [
        { id: 'deny-prod-web', behavior: 'deny', target: 'group:prod/web', reason: 'prod is frozen' },
      ],
      removedBuiltins: [],
    }),
    async () => {
      const engine = await createOperatorPermissionEngine();
      const denied = engine.evaluate(
        {
          toolName: 'terminal_execute',
          capabilityId: 'terminal.execute',
          args: { command: 'systemctl restart nginx' },
          hostId: 'h1',
          groupPath: 'prod/web',
        },
        'bypass',
      );
      assert.equal(denied.behavior, 'deny');
      assert.equal(denied.ruleId, 'deny-prod-web');

      // A host outside the group is untouched by the group rule.
      const allowed = engine.evaluate(
        {
          toolName: 'terminal_execute',
          capabilityId: 'terminal.execute',
          args: { command: 'systemctl restart nginx' },
          hostId: 'h2',
          groupPath: 'prod/db',
        },
        'bypass',
      );
      assert.equal(allowed.behavior, 'allow');
    },
  );
});
