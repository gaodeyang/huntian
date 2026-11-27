import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createBridgePluginToolBridge,
  createPluginToolPool,
  pluginGroupId,
  type PluginToolBridge,
  type PluginToolEntry,
} from './pluginToolPool';
import { mergeExternalToolSnapshots } from './merge';
import { EMPTY_EXTERNAL_TOOL_SNAPSHOT, type ExternalToolSnapshot } from './types';
import { PermissionEngine } from '../policy/permissionEngine';

function entry(overrides: Partial<PluginToolEntry['tool']> & { pluginId?: string } = {}): PluginToolEntry {
  const { pluginId = 'com.example.widget', ...tool } = overrides;
  return {
    pluginId,
    pluginVersion: '1.0.0',
    pluginDisplayName: 'Widget Tools',
    tool: {
      name: 'lookup_widget',
      description: 'Look up a widget by id.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } } },
      rpcMethod: 'tools.lookupWidget',
      ...tool,
    },
  };
}

function fakeBridge(
  entries: PluginToolEntry[],
  invoke: PluginToolBridge['invokeTool'] = async () => 'ok',
): PluginToolBridge & { calls: Array<{ pluginId: string; name: string; args: unknown }> } {
  const calls: Array<{ pluginId: string; name: string; args: unknown }> = [];
  return {
    calls,
    listTools: async () => entries,
    invokeTool: async (pluginId, name, args) => {
      calls.push({ pluginId, name, args });
      return invoke(pluginId, name, args);
    },
  };
}

test('a plugin tool joins an external group and is named by its plugin slug', async () => {
  const pool = createPluginToolPool(fakeBridge([entry()]));
  const snapshot = await pool.refresh();

  assert.equal(snapshot.groups.length, 1);
  assert.equal(snapshot.groups[0].id, pluginGroupId('com.example.widget'));
  assert.equal(snapshot.groups[0].id, 'plugin:com.example.widget');
  assert.equal(snapshot.groups[0].scope, 'external');
  assert.deepEqual(snapshot.groups[0].capabilityIds, ['plugin:com.example.widget.lookup_widget']);

  const binding = snapshot.bindings[0];
  assert.equal(binding.scope, 'plugin');
  assert.equal(binding.sourceName, 'com.example.widget');
  assert.equal(binding.remoteName, 'lookup_widget');
  // The dotted plugin id is flattened into the model-visible name.
  assert.equal(binding.name, 'com_example_widget_lookup_widget');
  assert.match(binding.name, /^[A-Za-z0-9_-]+$/);
  // The contract has no read-only declaration, so a plugin tool may write.
  assert.equal(binding.policy.write, true);
  assert.equal(binding.policy.selfCheck, 'conservative');
});

test('execute routes the call to the plugin runtime and returns text', async () => {
  const bridge = fakeBridge([entry()], async () => 'the widget is blue');
  const pool = createPluginToolPool(bridge);
  const snapshot = await pool.refresh();

  const result = await snapshot.bindings[0].execute({ id: 'w-1' });

  assert.equal(result, 'the widget is blue');
  assert.deepEqual(bridge.calls, [{ pluginId: 'com.example.widget', name: 'lookup_widget', args: { id: 'w-1' } }]);
});

test('a structured plugin result is stringified for the model', async () => {
  const pool = createPluginToolPool(fakeBridge([entry()], async () => ({ ok: true, count: 2 })));
  const snapshot = await pool.refresh();

  assert.equal(await snapshot.bindings[0].execute({}), '{"ok":true,"count":2}');
});

test('a failing plugin call is returned as an error string, never thrown', async () => {
  const pool = createPluginToolPool(fakeBridge([entry()], async () => {
    throw new Error('the plugin runtime exploded');
  }));
  const snapshot = await pool.refresh();

  // The tool_use/tool_result pairing depends on execute resolving, not throwing.
  const result = await snapshot.bindings[0].execute({});
  assert.match(result, /the plugin runtime exploded/);
});

test('a bridge that fails to list tools yields an empty pool, not a thrown turn', async () => {
  const pool = createPluginToolPool({
    listTools: async () => { throw new Error('plugin runtime disabled'); },
    invokeTool: async () => 'unreachable',
  });
  const snapshot = await pool.refresh();
  assert.deepEqual(snapshot, EMPTY_EXTERNAL_TOOL_SNAPSHOT);
});

test('the permission engine evaluates a plugin tool like any external call', async () => {
  const pool = createPluginToolPool(fakeBridge([entry()]));
  const snapshot = await pool.refresh();
  const binding = snapshot.bindings[0];
  const engine = new PermissionEngine({ rules: [] });

  // No read-only declaration => assumed to write => the conservative self-check
  // asks, and a self-check is bypass-immune.
  for (const mode of ['confirm', 'bypass', 'accept-edits', 'observer'] as const) {
    const decision = engine.evaluate({
      toolName: binding.name,
      capabilityId: binding.capabilityId,
      args: { id: 'w-1' },
      external: true,
      policy: { write: binding.policy.write },
    }, mode);
    assert.equal(decision.behavior, 'ask', `mode ${mode} must still ask`);
    assert.equal(decision.source, 'self-check');
  }

  // A DENY rule naming the synthetic capability id wins outright.
  const denying = new PermissionEngine({
    rules: [{
      id: 'no-widget',
      behavior: 'deny',
      capabilityId: binding.capabilityId,
      reason: 'Widgets are forbidden.',
    }],
  });
  const denied = denying.evaluate({
    toolName: binding.name,
    capabilityId: binding.capabilityId,
    args: {},
    external: true,
    policy: { write: true },
  }, 'bypass');
  assert.equal(denied.behavior, 'deny');
  assert.equal(denied.ruleId, 'no-widget');
});

test('createBridgePluginToolBridge needs both preload methods', () => {
  assert.equal(createBridgePluginToolBridge(undefined), undefined);
  assert.equal(createBridgePluginToolBridge({}), undefined);
  assert.equal(createBridgePluginToolBridge({ listPluginTools: async () => [] }), undefined);
  const bridge = createBridgePluginToolBridge({
    listPluginTools: async () => [],
    invokePluginTool: async () => 'ok',
  });
  assert.ok(bridge);
});

// --- merge -----------------------------------------------------------------

function snapshotWith(
  groupId: string,
  bindings: Array<{ name: string; capabilityId: string }>,
): ExternalToolSnapshot {
  return {
    groups: [{
      id: groupId,
      label: groupId,
      scope: 'external',
      capabilityIds: bindings.map(binding => binding.capabilityId),
      enabled: true,
    }],
    bindings: bindings.map(binding => ({
      name: binding.name,
      capabilityId: binding.capabilityId,
      description: '',
      inputSchema: {},
      remoteName: binding.name,
      groupId,
      sourceName: groupId,
      scope: 'mcp' as const,
      stale: false,
      policy: { write: true, selfCheck: 'conservative' as const },
      execute: async () => 'ok',
    })),
  };
}

test('merge concatenates groups and re-uniquifies colliding names', () => {
  const mcp = snapshotWith('mcp:com_example_fs', [
    { name: 'com_example_fs_read', capabilityId: 'mcp:com_example_fs.read' },
  ]);
  const plugin = snapshotWith('plugin:com.example.fs', [
    // Sanitizes to the same model-visible name as the MCP tool above.
    { name: 'com_example_fs_read', capabilityId: 'plugin:com.example.fs.read' },
  ]);

  const merged = mergeExternalToolSnapshots(mcp, plugin);

  assert.deepEqual(merged.groups.map(group => group.id), ['mcp:com_example_fs', 'plugin:com.example.fs']);
  assert.deepEqual(merged.bindings.map(binding => binding.name), ['com_example_fs_read', 'com_example_fs_read_2']);
  // A rename never touches the capability id, so groups and rules stay valid.
  assert.deepEqual(
    merged.bindings.map(binding => binding.capabilityId),
    ['mcp:com_example_fs.read', 'plugin:com.example.fs.read'],
  );
  assert.equal(new Set(merged.bindings.map(binding => binding.name)).size, 2);
});

test('merge leaves non-colliding names untouched and is deterministic', () => {
  const a = snapshotWith('mcp:alpha', [{ name: 'alpha_one', capabilityId: 'mcp:alpha.one' }]);
  const b = snapshotWith('plugin:beta', [{ name: 'beta_two', capabilityId: 'plugin:beta.two' }]);

  const merged = mergeExternalToolSnapshots(a, b);
  assert.deepEqual(merged.bindings.map(binding => binding.name), ['alpha_one', 'beta_two']);
  // Stable across calls so a name does not drift between loop steps.
  const again = mergeExternalToolSnapshots(a, b);
  assert.deepEqual(again.bindings.map(binding => binding.name), ['alpha_one', 'beta_two']);
});

test('merging empty snapshots is empty', () => {
  const merged = mergeExternalToolSnapshots(EMPTY_EXTERNAL_TOOL_SNAPSHOT, EMPTY_EXTERNAL_TOOL_SNAPSHOT);
  assert.deepEqual(merged, EMPTY_EXTERNAL_TOOL_SNAPSHOT);
});
