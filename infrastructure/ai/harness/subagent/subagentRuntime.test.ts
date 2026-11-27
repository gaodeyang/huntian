import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';

import {
  buildSubagentSystemPrompt,
  createSubagentBundle,
  createSubagentRegistry,
  extractSubagentResult,
  getSubagentEventBus,
  getSubagentRegistry,
  readSubagentSettings,
  resolveAgentDefinition,
  runSubagent,
  _resetSubagentRuntimesForTests,
} from './subagentRuntime';
import { createSubagentEventBus } from './subagentEventBus';
import type { SubagentEvent } from './types';
import type { PolicyOpsToolSpec, PolicyOpsToolsBundle } from '../turnDrivers/policyOps/opsTools';
import { createEquippedToolsController } from '../turnDrivers/policyOps/opsTools/toolGroups';
import type { CattyToolContext } from '../cattyRuntimeContext';
import { EMPTY_EXTERNAL_TOOL_SNAPSHOT } from '../externalTools/types';

// --- helpers ---------------------------------------------------------------

function usage(): LanguageModelV4Usage {
  return {
    inputTokens: { total: 10, noCache: 10, cacheRead: undefined, cacheWrite: undefined },
    outputTokens: { total: 5, text: 5, reasoning: undefined },
  };
}

function textTurn(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    { type: 'finish', finishReason: { unified: 'stop', raw: undefined }, usage: usage() },
  ];
}

function makeSpec(toolName: string, capabilityId: string): PolicyOpsToolSpec {
  return {
    capabilityId,
    toolName,
    rpcMethod: null,
    description: `${toolName} test tool`,
    inputShape: {},
    policy: { write: false, bypassesApproval: false },
  };
}

interface FakeTool {
  execute: (args: Record<string, unknown>, options: unknown) => Promise<unknown>;
  inputSchema?: unknown;
}

function makeBundle(
  specs: PolicyOpsToolSpec[],
  tools: Record<string, FakeTool>,
): PolicyOpsToolsBundle {
  return {
    tools: tools as unknown as PolicyOpsToolsBundle['tools'],
    toolsContext: {} as Record<string, CattyToolContext>,
    specs,
    specByToolName: new Map(specs.map(spec => [spec.toolName, spec])),
    declarations: [],
    equipped: createEquippedToolsController('chat-subagent-test'),
    buildTools: () => tools as unknown as PolicyOpsToolsBundle['tools'],
    buildDeclarations: () => [],
    registerHarnessTool: () => {},
    isKnownTool: (toolName: string) => toolName in tools,
    isToolEquipped: (toolName: string) => toolName in tools,
    externalTools: () => EMPTY_EXTERNAL_TOOL_SNAPSHOT,
    externalBindingFor: () => undefined,
    externalToolNameForCapability: () => undefined,
  };
}

function makeModel(stepChunks: LanguageModelV4StreamPart[][]) {
  const prompts: unknown[] = [];
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      prompts.push(options.prompt);
      const chunks = stepChunks[step] ?? textTurn(`(extra step ${step})`);
      step += 1;
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  return { model, prompts, stepCount: () => step };
}

function parentBundle(): PolicyOpsToolsBundle {
  const specs = [
    makeSpec('terminal_execute', 'terminal.execute'),
    makeSpec('sftp_read', 'sftp.read'),
  ];
  const tools: Record<string, FakeTool> = {
    terminal_execute: { execute: async () => 'ok' },
    sftp_read: { execute: async () => 'ok' },
  };
  return makeBundle(specs, tools);
}

// --- tests -----------------------------------------------------------------

test('a child gets its own tool subset: only the allowed capabilities', () => {
  const parent = parentBundle();
  const askUser = { execute: async () => 'ok' } as unknown as PolicyOpsToolsBundle['tools'][string];
  const bundle = createSubagentBundle({
    parentBundle: parent,
    allowedCapabilityIds: ['sftp.read'],
    askUserTool: askUser,
  });

  const toolNames = Object.keys(bundle.buildTools());
  assert.deepEqual(toolNames.sort(), ['ask_user', 'sftp_read']);
  assert.equal(bundle.isToolEquipped('terminal_execute'), false);
  assert.equal(bundle.isToolEquipped('sftp_read'), true);
  assert.equal(bundle.isToolEquipped('ask_user'), true);
});

test("a child's context does not leak into the parent", async () => {
  const parent = parentBundle();
  const parentToolsBefore = Object.keys(parent.buildTools()).sort();
  const busEvents: SubagentEvent[] = [];
  const bus = createSubagentEventBus();
  bus.on(event => busEvents.push(event));

  const { model, prompts } = makeModel([
    textTurn('The child inspected the logs and found nothing unusual.'),
  ]);

  const result = await runSubagent({
    spec: {
      name: 'inspector',
      instruction: 'Inspect the logs and report.',
      allowedCapabilityIds: ['sftp.read'],
      maxSteps: 3,
      exposeToUser: true,
    },
    model: model as never,
    modelId: 'test-model',
    parentBundle: parent,
    parentSystemInstructions: 'You are 混天 huntian-AI.',
    task: 'Check the error log on host-1.',
    signal: new AbortController().signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
    scopeType: 'terminal',
    maxSteps: 3,
    depth: 1,
    maxDepth: 1,
    registry: createSubagentRegistry('chat-1'),
    eventBus: bus,
  });

  assert.equal(result.ok, true);
  assert.match(result.result, /nothing unusual/);

  // The parent's tool surface is untouched — the child owns a carved copy.
  assert.deepEqual(Object.keys(parent.buildTools()).sort(), parentToolsBefore);
  // The child's prompt starts from the task alone, not the parent's history.
  const prompt = JSON.stringify(prompts[0]);
  assert.match(prompt, /Check the error log on host-1/);
  assert.match(prompt, /Subagent Role: inspector/);

  // expose_to_user raises the exposed event on the bus.
  const exposed = busEvents.filter(event => event.type === 'subagent_exposed');
  assert.equal(exposed.length, 2, 'exposed at start and at completion');
  assert.equal(exposed[0]?.type === 'subagent_exposed' ? exposed[0].status : '', 'running');
  assert.equal(exposed[1]?.type === 'subagent_exposed' ? exposed[1].status : '', 'completed');
  assert.match(
    exposed[1]?.type === 'subagent_exposed' ? exposed[1].result ?? '' : '',
    /nothing unusual/,
  );
  assert.ok(busEvents.some(event => event.type === 'subagent_started'));
  assert.ok(busEvents.some(event => event.type === 'subagent_completed'));

  // The child's narration is captured — but on the bus, never on the
  // parent's event stream.
  const deltas = busEvents.filter(event => event.type === 'subagent_delta');
  assert.ok(deltas.length > 0, 'the child streams onto the bus');
  assert.match(
    deltas.map(event => event.type === 'subagent_delta' ? event.text : '').join(''),
    /nothing unusual/,
  );
});

test('a child without expose_to_user stays invisible on the bus', async () => {
  const busEvents: SubagentEvent[] = [];
  const bus = createSubagentEventBus();
  bus.on(event => busEvents.push(event));
  const { model } = makeModel([textTurn('done')]);

  await runSubagent({
    spec: {
      name: 'quiet',
      instruction: 'Do a small thing.',
      allowedCapabilityIds: ['sftp.read'],
    },
    model: model as never,
    modelId: 'test-model',
    parentBundle: parentBundle(),
    parentSystemInstructions: 'base',
    task: 'do it',
    signal: new AbortController().signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
    scopeType: 'global',
    maxSteps: 2,
    depth: 1,
    maxDepth: 1,
    registry: createSubagentRegistry('chat-1'),
    eventBus: bus,
  });

  assert.equal(busEvents.some(event => event.type === 'subagent_exposed'), false);
});

test('the parent sees the child live through the exposure callback', async () => {
  const exposures: Array<{ status: string; result?: string }> = [];
  const { model } = makeModel([textTurn('the report')]);

  await runSubagent({
    spec: {
      name: 'inspector',
      instruction: 'Look around.',
      allowedCapabilityIds: ['sftp.read'],
      exposeToUser: true,
    },
    model: model as never,
    modelId: 'test-model',
    parentBundle: parentBundle(),
    parentSystemInstructions: 'base',
    task: 'do it',
    signal: new AbortController().signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
    scopeType: 'global',
    maxSteps: 2,
    depth: 1,
    maxDepth: 1,
    registry: createSubagentRegistry('chat-1'),
    eventBus: createSubagentEventBus(),
    onExposed: exposure => exposures.push(exposure),
  });

  assert.equal(exposures.length, 2);
  assert.equal(exposures[0]?.status, 'running');
  assert.equal(exposures[1]?.status, 'completed');
  assert.equal(exposures[1]?.result, 'the report');
});

test('a failing child reports the failure through the exposure callback', async () => {
  const exposures: Array<{ status: string; result?: string }> = [];
  const model = new MockLanguageModelV4({
    doStream: async () => {
      throw new Error('the provider exploded');
    },
  });

  const result = await runSubagent({
    spec: {
      name: 'inspector',
      instruction: 'Look around.',
      allowedCapabilityIds: ['sftp.read'],
      exposeToUser: true,
    },
    model: model as never,
    modelId: 'test-model',
    parentBundle: parentBundle(),
    parentSystemInstructions: 'base',
    task: 'do it',
    signal: new AbortController().signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
    scopeType: 'global',
    maxSteps: 2,
    depth: 1,
    maxDepth: 1,
    registry: createSubagentRegistry('chat-1'),
    eventBus: createSubagentEventBus(),
    onExposed: exposure => exposures.push(exposure),
  });

  assert.equal(result.ok, false);
  assert.equal(exposures[0]?.status, 'running');
  assert.equal(exposures[1]?.status, 'failed');
  assert.match(exposures[1]?.result ?? '', /the provider exploded/);
});

test('the registry caps concurrent subagents and releases on release', () => {
  const registry = createSubagentRegistry('chat-1');
  assert.equal(registry.acquire('a', 2), true);
  assert.equal(registry.acquire('b', 2), true);
  assert.equal(registry.acquire('c', 2), false);
  registry.release('a');
  assert.equal(registry.acquire('c', 2), true);
  assert.deepEqual(registry.active().sort(), ['b', 'c']);
});

test('the per-session registry and bus are singletons', () => {
  _resetSubagentRuntimesForTests();
  assert.equal(getSubagentRegistry('chat-1'), getSubagentRegistry('chat-1'));
  assert.notEqual(getSubagentRegistry('chat-1'), getSubagentRegistry('chat-2'));
  assert.equal(getSubagentEventBus('chat-1'), getSubagentEventBus('chat-1'));
  assert.notEqual(getSubagentEventBus('chat-1'), getSubagentEventBus('chat-2'));
});

test('the child prompt keeps the parent instructions under the role header', () => {
  const prompt = buildSubagentSystemPrompt('Parent rules.', {
    name: 'inspector',
    instruction: 'Inspect things.',
    allowedCapabilityIds: [],
  });
  assert.match(prompt, /# Subagent Role: inspector/);
  assert.match(prompt, /Inspect things\./);
  assert.match(prompt, /Parent rules\./);
});

test('the child result is the last assistant text it produced', () => {
  const text = extractSubagentResult([
    { role: 'user', content: 'task' },
    { role: 'assistant', content: [{ type: 'text', text: 'the answer' }] },
  ]);
  assert.equal(text, 'the answer');
});

test('settings fall back to the compiled-in defaults without a bridge', async () => {
  const settings = await readSubagentSettings(undefined);
  assert.equal(settings.maxDepth, 2);
  assert.equal(settings.maxConcurrent, 3);
});

test('settings are read from the bridge and clamped to the ceilings', async () => {
  const settings = await readSubagentSettings({
    huntianAgentGetSettings: async () => ({
      ok: true,
      settings: {
        v: 1,
        permissionMode: 'confirm',
        memory: { enabled: true, userIndexBudget: 1, hostIndexBudget: 1, recallTopN: 1 },
        instructionsBudget: 10,
        subagents: { maxDepth: 9, maxConcurrent: 99 },
      },
    }),
  });
  assert.equal(settings.maxDepth, 2);
  assert.equal(settings.maxConcurrent, 3);
});

test('a role definition is resolved through the bridge', async () => {
  const definition = await resolveAgentDefinition({
    huntianAgentGetAgentDef: async (name) => ({
      ok: true,
      definition: {
        name,
        description: 'Reads logs',
        tools: ['sftp.read'],
        maxDepth: 1,
        instruction: 'Read the logs.',
      },
    }),
  }, 'inspector');
  assert.equal(definition?.name, 'inspector');
  assert.deepEqual(definition?.tools, ['sftp.read']);

  const missing = await resolveAgentDefinition({
    huntianAgentGetAgentDef: async () => ({ ok: true, definition: null }),
  }, 'nope');
  assert.equal(missing, undefined);
});
