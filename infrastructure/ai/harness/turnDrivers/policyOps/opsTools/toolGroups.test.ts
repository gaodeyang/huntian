import test from 'node:test';
import assert from 'node:assert/strict';

import sidebarToolSpecs from '../../../generated/sidebarToolSpecs.json';
import globalAgentToolSpecs from '../../../generated/globalAgentToolSpecs.json';
import {
  BUILTIN_TOOL_GROUPS,
  activeCapabilityIds,
  applyResetEquippedTools,
  createDefaultEquippedTools,
  createEquippedToolsController,
  describeEquippedTools,
  getEquippedToolsController,
  groupForCapability,
  isCapabilityAvailable,
  isGroupEnabled,
  _resetEquippedToolsControllersForTests,
  type ToolGroup,
} from './toolGroups';

const catalogCapabilityIds = new Set<string>([
  ...sidebarToolSpecs.map(spec => spec.capabilityId),
  ...globalAgentToolSpecs.map(spec => spec.capabilityId),
]);

function externalGroup(enabled: boolean): ToolGroup {
  return {
    id: 'plugin-tools',
    label: 'Plugin contributed tools',
    scope: 'external',
    capabilityIds: ['plugin.diagnostic.run'],
    enabled,
  };
}

test('the built-in partition covers every catalog capability exactly once', () => {
  const seen = new Map<string, string[]>();
  for (const group of BUILTIN_TOOL_GROUPS) {
    for (const capabilityId of group.capabilityIds) {
      const owners = seen.get(capabilityId) ?? [];
      owners.push(group.id);
      seen.set(capabilityId, owners);
    }
  }
  const missing = [...catalogCapabilityIds].filter(id => !seen.has(id));
  assert.deepEqual(missing, [], `catalog capabilities without a group: ${missing.join(', ')}`);
  const duplicated = [...seen.entries()].filter(([, owners]) => owners.length > 1);
  assert.deepEqual(duplicated, [], 'a capability may only belong to one group');
});

test('every built-in group is a meta group and starts enabled', () => {
  for (const group of BUILTIN_TOOL_GROUPS) {
    assert.equal(group.scope, 'meta');
    assert.equal(group.enabled, true);
  }
});

test('the default equipped set activates every meta group', () => {
  const equipped = createDefaultEquippedTools();
  assert.equal(equipped.activeMetaGroupIds.length, BUILTIN_TOOL_GROUPS.length);
  assert.equal(isGroupEnabled(equipped, 'terminal'), true);
  assert.equal(activeCapabilityIds(equipped).has('terminal.execute'), true);
});

test('reset uses replacement semantics: named groups stay, the rest go', () => {
  const equipped = createDefaultEquippedTools();
  const result = applyResetEquippedTools(equipped, ['terminal']);
  assert.deepEqual(result.equipped.activeMetaGroupIds, ['terminal']);
  assert.equal(isGroupEnabled(result.equipped, 'terminal'), true);
  assert.equal(isGroupEnabled(result.equipped, 'web'), false);
  assert.equal(isGroupEnabled(result.equipped, 'vault.read'), false);
  assert.deepEqual(result.unknownGroupIds, []);
  assert.deepEqual(result.externalGroupIds, []);
});

test('an empty reset deactivates every meta group', () => {
  const result = applyResetEquippedTools(createDefaultEquippedTools(), []);
  assert.deepEqual(result.equipped.activeMetaGroupIds, []);
  assert.equal(activeCapabilityIds(result.equipped).size, 0);
});

test('external groups survive a reset untouched', () => {
  const equipped = createDefaultEquippedTools([
    ...BUILTIN_TOOL_GROUPS,
    externalGroup(true),
    { ...externalGroup(true), id: 'mcp-tools', label: 'MCP tools' },
  ]);
  // One external group starts disabled — the reset must not switch it on.
  const withDisabled = {
    ...equipped,
    groups: equipped.groups.map(group =>
      group.id === 'mcp-tools' ? { ...group, enabled: false } : group),
  };
  const result = applyResetEquippedTools(withDisabled, ['terminal']);
  assert.equal(isGroupEnabled(result.equipped, 'plugin-tools'), true);
  assert.equal(isGroupEnabled(result.equipped, 'mcp-tools'), false);
  // Naming an external group does not activate it — reset never owns those.
  const named = applyResetEquippedTools(withDisabled, ['terminal', 'plugin-tools']);
  assert.equal(isGroupEnabled(named.equipped, 'plugin-tools'), true);
  assert.deepEqual(named.externalGroupIds, ['plugin-tools']);
  assert.deepEqual(named.equipped.activeMetaGroupIds, ['terminal']);
});

test('unknown group ids are reported instead of silently ignored', () => {
  const result = applyResetEquippedTools(createDefaultEquippedTools(), ['terminal', 'nope']);
  assert.deepEqual(result.unknownGroupIds, ['nope']);
  assert.deepEqual(result.equipped.activeMetaGroupIds, ['terminal']);
});

test('a capability in a disabled group is unavailable, an ungrouped one is not', () => {
  const equipped = createDefaultEquippedTools();
  assert.equal(isCapabilityAvailable(equipped, 'terminal.execute'), true);
  const off = applyResetEquippedTools(equipped, []).equipped;
  assert.equal(isCapabilityAvailable(off, 'terminal.execute'), false);
  // A capability nobody grouped stays available so a new catalog entry never
  // disappears silently.
  assert.equal(isCapabilityAvailable(off, 'brand.new.capability'), true);
});

test('groupForCapability finds the owning group', () => {
  const equipped = createDefaultEquippedTools();
  assert.equal(groupForCapability(equipped, 'terminal.execute')?.id, 'terminal');
  assert.equal(groupForCapability(equipped, 'nope'), undefined);
});

test('the controller bumps its version and notifies subscribers on a change', () => {
  const controller = createEquippedToolsController('chat-1');
  let notifications = 0;
  const unsubscribe = controller.subscribe(() => { notifications += 1; });
  const before = controller.version();
  controller.set(applyResetEquippedTools(controller.get(), ['web']).equipped);
  assert.equal(controller.version(), before + 1);
  assert.equal(notifications, 1);
  assert.deepEqual(controller.get().activeMetaGroupIds, ['web']);
  unsubscribe();
  controller.set(applyResetEquippedTools(controller.get(), []).equipped);
  assert.equal(notifications, 1);
});

test('one controller per chat session, so a reset survives the turn', () => {
  _resetEquippedToolsControllersForTests();
  const first = getEquippedToolsController('chat-1');
  first.set(applyResetEquippedTools(first.get(), ['terminal']).equipped);
  const second = getEquippedToolsController('chat-1');
  assert.equal(second, first);
  assert.deepEqual(second.get().activeMetaGroupIds, ['terminal']);
  assert.notEqual(getEquippedToolsController('chat-2'), first);
  _resetEquippedToolsControllersForTests();
});

test('describeEquippedTools reports the state of every group', () => {
  const text = describeEquippedTools(applyResetEquippedTools(createDefaultEquippedTools(), ['terminal']).equipped);
  assert.match(text, /- terminal \(Terminal execution\): equipped/);
  assert.match(text, /- web \(Web search and URL fetch\): not equipped/);
});
