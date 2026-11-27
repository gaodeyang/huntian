import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';

import {
  AGENT_SPAWN_TOOL_NAME,
  agentSpawnDeclaration,
  createAgentSpawnTool,
  resolveSpawnRequest,
} from './agentSpawnTool';
import { createSubagentRegistry } from '../../../subagent/subagentRuntime';
import { createSubagentEventBus } from '../../../subagent/subagentEventBus';
import type { SubagentEvent } from '../../../subagent/types';
import type { AgentEvent } from '../../../types';
import type { PolicyOpsToolSpec, PolicyOpsToolsBundle } from '../opsTools';
import { createEquippedToolsController } from './toolGroups';
import type { CattyToolContext } from '../../../cattyRuntimeContext';
import { EMPTY_EXTERNAL_TOOL_SNAPSHOT } from '../../../externalTools/types';
import { MiddlewareChain } from '../../../middleware/chain';
import { createToolResultEvictionMiddleware } from '../../../middleware/toolResultEvictionMiddleware';
import { createToolRunner } from '../toolExecutor';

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

function parentBundle(): PolicyOpsToolsBundle {
  const specs = [
    makeSpec('terminal_execute', 'terminal.execute'),
    makeSpec('sftp_read', 'sftp.read'),
  ];
  const tools = {
    terminal_execute: { execute: async () => 'ok' },
    sftp_read: { execute: async () => 'ok' },
  };
  return {
    tools: tools as unknown as PolicyOpsToolsBundle['tools'],
    toolsContext: {} as Record<string, CattyToolContext>,
    specs,
    specByToolName: new Map(specs.map(spec => [spec.toolName, spec])),
    declarations: [],
    equipped: createEquippedToolsController('chat-spawn-test'),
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

function makeModel(text: string) {
  return new MockLanguageModelV4({
    doStream: async () => ({
      stream: simulateReadableStream({ chunks: textTurn(text) }),
    }),
  });
}

type ExecutableTool = {
  execute?: (
    input: unknown,
    options: { toolCallId: string; messages: unknown[] },
  ) => Promise<unknown>;
};

async function runSpawn(
  registration: { tool: unknown },
  input: Record<string, unknown>,
): Promise<string> {
  const tool = registration.tool as ExecutableTool;
  assert.ok(typeof tool.execute === 'function', 'the spawn tool must be executable');
  const result = await tool.execute!(input, { toolCallId: 'call-1', messages: [] });
  return typeof result === 'string' ? result : JSON.stringify(result);
}

function makeDeps(overrides: Record<string, unknown> = {}) {
  const events: AgentEvent[] = [];
  const busEvents: SubagentEvent[] = [];
  const bus = createSubagentEventBus();
  bus.on(event => busEvents.push(event));
  const deps = {
    parentBundle: parentBundle(),
    model: makeModel('The child finished its work.') as never,
    modelId: 'test-model',
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto' as const,
    scopeType: 'global' as const,
    signal: new AbortController().signal,
    systemInstructions: 'Parent instructions.',
    maxSteps: 4,
    depth: 0,
    maxDepth: 2,
    registry: createSubagentRegistry('chat-1'),
    eventBus: bus,
    emit: (event: AgentEvent) => { events.push(event); },
    resolveDefinition: async () => undefined,
    ...overrides,
  };
  return { deps, events, busEvents };
}

// --- tests -----------------------------------------------------------------

test('the spawn request resolves a definition against the parent capabilities', () => {
  const resolved = resolveSpawnRequest(
    { name: 'inspector', task: 'read the log' },
    {
      parentCapabilityIds: ['sftp.read'],
      settings: { maxDepth: 2, maxConcurrent: 3 },
      definition: {
        name: 'inspector',
        description: 'Reads logs',
        tools: ['sftp.read', 'terminal.execute'],
        instruction: 'Read logs.',
      },
      defaultMaxSteps: 5,
    },
  );
  // The definition may only narrow the parent.
  assert.deepEqual(resolved.spec.allowedCapabilityIds, ['sftp.read']);
  assert.deepEqual(resolved.droppedTools, ['terminal.execute']);
  assert.equal(resolved.spec.maxSteps, 5);
  assert.equal(resolved.spec.exposeToUser, false);
});

test('a definition never raises the depth above the settings ceiling', () => {
  const resolved = resolveSpawnRequest(
    { name: 'inspector', task: 'read the log' },
    {
      parentCapabilityIds: ['sftp.read'],
      settings: { maxDepth: 1, maxConcurrent: 3 },
      definition: {
        name: 'inspector',
        description: 'Reads logs',
        tools: ['sftp.read'],
        maxDepth: 5,
        instruction: 'Read logs.',
      },
      defaultMaxSteps: 5,
    },
  );
  assert.equal(resolved.spec.maxDepth, 1);
});

test('an ad-hoc spawn inherits the parent tools but cannot spawn children', () => {
  const resolved = resolveSpawnRequest(
    { task: 'do a thing', instruction: 'Be terse.' },
    {
      parentCapabilityIds: ['sftp.read', 'terminal.execute'],
      settings: { maxDepth: 2, maxConcurrent: 3 },
      defaultMaxSteps: 5,
    },
  );
  assert.deepEqual(resolved.spec.allowedCapabilityIds, ['sftp.read', 'terminal.execute']);
  assert.equal(resolved.spec.maxDepth, 1);
  assert.equal(resolved.spec.instruction, 'Be terse.');
});

test('a spawn beyond the depth ceiling is refused', async () => {
  const { deps } = makeDeps({ depth: 2, maxDepth: 2 });
  const registration = createAgentSpawnTool(deps);
  const result = await runSpawn(registration, { task: 'go deeper' });
  assert.match(result, /depth ceiling \(2\) is reached/);
});

test('an unknown definition name is refused', async () => {
  const { deps } = makeDeps();
  const registration = createAgentSpawnTool(deps);
  const result = await runSpawn(registration, { name: 'nope', task: 'do it' });
  assert.match(result, /no agent definition named "nope"/);
});

test('a spawn without a task or an instruction is refused', async () => {
  const { deps } = makeDeps();
  const registration = createAgentSpawnTool(deps);
  assert.match(await runSpawn(registration, { task: '   ' }), /needs a task/);
  assert.match(
    await runSpawn(registration, { task: 'do it' }),
    /either a definition name or an instruction/,
  );
});

test('a spawn beyond the concurrency cap is refused', async () => {
  const registry = createSubagentRegistry('chat-1');
  assert.equal(registry.acquire('other-1', 1), true);
  const { deps } = makeDeps({
    registry,
    settings: { maxDepth: 2, maxConcurrent: 1 },
  });
  const registration = createAgentSpawnTool(deps);
  const result = await runSpawn(registration, { task: 'do it', instruction: 'be terse' });
  assert.match(result, /already running in this chat/);
});

test('the child report comes back as the tool result', async () => {
  const { deps } = makeDeps();
  const registration = createAgentSpawnTool(deps);
  const result = await runSpawn(registration, { task: 'inspect', instruction: 'be terse' });
  assert.match(result, /The child finished its work\./);
});

test('expose_to_user raises the SubagentExposedEvent on the parent stream', async () => {
  const { deps, events } = makeDeps();
  const registration = createAgentSpawnTool(deps);
  await runSpawn(registration, {
    task: 'inspect',
    instruction: 'be terse',
    expose_to_user: true,
  });

  const exposed = events.filter(event => event.type === 'subagent_exposed');
  // The child is announced while it runs, then reported on when it lands —
  // both under one id, so the activity updates in place instead of piling up.
  assert.equal(exposed.length, 2);
  const [running, finished] = exposed as Array<Extract<AgentEvent, { type: 'subagent_exposed' }>>;
  assert.equal(running.status, 'running');
  assert.equal(finished.status, 'completed');
  assert.equal(running.id, finished.id);
  assert.equal(finished.name, 'subagent');
  assert.match(finished.result ?? '', /The child finished its work\./);
});

test('without expose_to_user the parent stream stays silent', async () => {
  const { deps, events } = makeDeps();
  const registration = createAgentSpawnTool(deps);
  await runSpawn(registration, { task: 'inspect', instruction: 'be terse' });
  assert.equal(events.some(event => event.type === 'subagent_exposed'), false);
});

test('an oversized child report is truncated on its way back to the parent', async () => {
  const longReport = 'x'.repeat(100_000);
  const { deps } = makeDeps({ model: makeModel(longReport) as never });
  const registration = createAgentSpawnTool(deps);
  const base = parentBundle();
  const tools = {
    ...base.buildTools(),
    [AGENT_SPAWN_TOOL_NAME]: registration.tool,
  } as unknown as PolicyOpsToolsBundle['tools'];
  const bundle: PolicyOpsToolsBundle = {
    ...base,
    tools,
    buildTools: () => tools,
    isKnownTool: (toolName: string) => toolName in tools,
    isToolEquipped: (toolName: string) => toolName in tools,
  };

  const chain = new MiddlewareChain([createToolResultEvictionMiddleware()]);
  const runner = createToolRunner({
    chain,
    toolsBundle: bundle,
    signal: deps.signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
  });

  const outcome = await runner.runToolCall({
    toolCallId: 'call-1',
    toolName: AGENT_SPAWN_TOOL_NAME,
    args: { task: 'inspect', instruction: 'be terse' },
  }, [], 1);

  const text = outcome.output.type === 'text' ? outcome.output.value : '';
  assert.match(text, /characters evicted by the context budget middleware/);
  assert.ok(text.length < 100_000, 'the parent must not receive the whole report');
});

test('the concurrency cap never exceeds the compiled-in maximum', async () => {
  const registry = createSubagentRegistry('chat-1');
  // Three slots are the hard ceiling; a settings file cannot raise it.
  for (let index = 0; index < 3; index += 1) {
    assert.equal(registry.acquire(`other-${index}`, 99), true);
  }
  const { deps } = makeDeps({
    registry,
    settings: { maxDepth: 2, maxConcurrent: 99 },
  });
  const registration = createAgentSpawnTool(deps);
  const result = await runSpawn(registration, { task: 'do it', instruction: 'be terse' });
  assert.match(result, /3 subagents are already running in this chat/);
});

test('the spawn tool declaration matches the registered tool name', () => {  const declaration = agentSpawnDeclaration();
  assert.equal(declaration.name, AGENT_SPAWN_TOOL_NAME);
  assert.equal(declaration.type, 'function');
  const properties = declaration.inputSchema.properties as Record<string, { type: string }>;
  assert.equal(properties.task.type, 'string');
  assert.equal(properties.expose_to_user.type, 'boolean');
  assert.deepEqual(declaration.inputSchema.required, ['task']);
});
