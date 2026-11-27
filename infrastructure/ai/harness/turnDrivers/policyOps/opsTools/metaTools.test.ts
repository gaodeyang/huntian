import test from 'node:test';
import assert from 'node:assert/strict';

import {
  LIST_EQUIPPED_TOOLS_NAME,
  RESET_EQUIPPED_TOOLS_NAME,
  createListEquippedToolsTool,
  createResetEquippedToolsTool,
  listEquippedToolsDeclaration,
  listEquippedToolsResultContent,
  resetEquippedToolsDeclaration,
  resetEquippedToolsResultContent,
} from './metaTools';
import {
  BUILTIN_TOOL_GROUPS,
  createDefaultEquippedTools,
  createEquippedToolsController,
  isGroupEnabled,
  type ToolGroup,
} from './toolGroups';

type ExecuteFn = (input: unknown, options: { toolCallId: string }) => Promise<string>;

function externalGroup(enabled: boolean): ToolGroup {
  return {
    id: 'plugin-tools',
    label: 'Plugin contributed tools',
    scope: 'external',
    capabilityIds: ['plugin.diagnostic.run'],
    enabled,
  };
}

function setup(groups: ToolGroup[] = [...BUILTIN_TOOL_GROUPS]) {
  const controller = createEquippedToolsController('chat-1', groups);
  const reset = createResetEquippedToolsTool({ equipped: controller });
  const list = createListEquippedToolsTool({ equipped: controller });
  return {
    controller,
    resetExecute: reset.execute as unknown as ExecuteFn,
    listExecute: list.execute as unknown as ExecuteFn,
  };
}

test('reset_equipped_tools replaces the selection: named groups stay, the rest go', async () => {
  const { controller, resetExecute } = setup();
  const content = await resetExecute({ to_activate: ['terminal'] }, { toolCallId: 'call-1' });
  assert.match(content, /Tool groups updated/);
  assert.match(content, /- terminal \(Terminal execution\): equipped/);
  assert.match(content, /- web \(Web search and URL fetch\): not equipped/);
  assert.deepEqual(controller.get().activeMetaGroupIds, ['terminal']);
  assert.equal(isGroupEnabled(controller.get(), 'vault.read'), false);
});

test('reset_equipped_tools with an empty list deactivates every meta group', async () => {
  const { controller, resetExecute } = setup();
  await resetExecute({ to_activate: [] }, { toolCallId: 'call-1' });
  assert.deepEqual(controller.get().activeMetaGroupIds, []);
});

test('reset_equipped_tools reports unknown group ids', async () => {
  const { resetExecute } = setup();
  const content = await resetExecute({ to_activate: ['terminal', 'nope'] }, { toolCallId: 'call-1' });
  assert.match(content, /Unknown group id\(s\) ignored: nope/);
});

test('reset_equipped_tools never touches external groups', async () => {
  const { controller, resetExecute } = setup([...BUILTIN_TOOL_GROUPS, externalGroup(true)]);
  const content = await resetExecute({ to_activate: ['terminal', 'plugin-tools'] }, { toolCallId: 'call-1' });
  assert.match(content, /External group\(s\) are not controlled by reset_equipped_tools/);
  // The external group keeps its own state — it was already enabled.
  assert.equal(isGroupEnabled(controller.get(), 'plugin-tools'), true);
  assert.deepEqual(controller.get().activeMetaGroupIds, ['terminal']);
});

test('a disabled external group stays disabled across a reset', async () => {
  const { controller, resetExecute } = setup([...BUILTIN_TOOL_GROUPS, externalGroup(false)]);
  await resetExecute({ to_activate: ['terminal'] }, { toolCallId: 'call-1' });
  assert.equal(isGroupEnabled(controller.get(), 'plugin-tools'), false);
});

test('list_equipped_tools reports every group with its state', async () => {
  const { resetExecute, listExecute } = setup();
  const content = await listExecute({}, { toolCallId: 'call-1' });
  assert.match(content, /Equipped tool groups:/);
  assert.match(content, /- terminal \(Terminal execution\): equipped/);
  assert.match(content, /Active meta groups: .*terminal/);

  await resetExecute({ to_activate: ['web'] }, { toolCallId: 'call-2' });
  const after = await listExecute({}, { toolCallId: 'call-3' });
  assert.match(after, /- web \(Web search and URL fetch\): equipped/);
  assert.match(after, /- terminal \(Terminal execution\): not equipped/);
});

test('the declarations carry the tool names and a closed schema', () => {
  const reset = resetEquippedToolsDeclaration();
  assert.equal(reset.type, 'function');
  assert.equal(reset.name, RESET_EQUIPPED_TOOLS_NAME);
  assert.deepEqual(reset.inputSchema.required, ['to_activate']);
  assert.deepEqual(
    (reset.inputSchema.properties.to_activate as { type: string }).type,
    'array',
  );

  const list = listEquippedToolsDeclaration();
  assert.equal(list.name, LIST_EQUIPPED_TOOLS_NAME);
  assert.equal(list.inputSchema.additionalProperties, false);
  assert.deepEqual(list.inputSchema.properties, {});
});

test('the result builders describe the state without a live controller', () => {
  const equipped = createDefaultEquippedTools();
  const text = resetEquippedToolsResultContent(equipped, ['ghost'], []);
  assert.match(text, /Unknown group id\(s\) ignored: ghost/);
  assert.match(text, /- terminal \(Terminal execution\): equipped/);

  const listed = listEquippedToolsResultContent(equipped);
  assert.match(listed, /Active meta groups:/);
});
