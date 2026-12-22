import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';

import { runPolicyOpsLoop } from './policyOpsLoop';
import { stopAgentTurn } from '../../agentStop';
import { hasPendingApproval, onApprovalRequest, resolveApproval } from '../../../shared/approvalGate';
import { createPlanModeMiddleware } from '../../middleware/planModeMiddleware';
import type { MiddlewareBase } from '../../middleware/types';
import { OpsPlanStore } from '../../policy/planStore';
import type { PolicyOpsToolSpec, PolicyOpsToolsBundle } from './opsTools';
import { createInitialAgentRuntimeContext } from '../../runtimeContext';
import type { AgentEvent } from '../../types';
import type { AIPermissionMode, ChatMessage } from '../../../types';
import type { AgentToolContext } from '../../runtimeContext';
import type { ModelMessage } from 'ai';
import { createEquippedToolsController } from './opsTools/toolGroups';
import { EMPTY_EXTERNAL_TOOL_SNAPSHOT } from '../../externalTools/types';

// --- helpers ---------------------------------------------------------------

function usage(overrides?: Partial<{
  inputTotal: number; cacheRead: number; outputTotal: number; reasoning: number;
}>): LanguageModelV4Usage {
  return {
    inputTokens: {
      total: overrides?.inputTotal ?? 10,
      noCache: overrides?.inputTotal ?? 10,
      cacheRead: overrides?.cacheRead,
      cacheWrite: undefined,
    },
    outputTokens: {
      total: overrides?.outputTotal ?? 5,
      text: overrides?.outputTotal ?? 5,
      reasoning: overrides?.reasoning,
    },
  };
}

function finishChunk(overrides?: Parameters<typeof usage>[0]): LanguageModelV4StreamPart {
  return {
    type: 'finish',
    finishReason: { unified: 'stop', raw: undefined },
    usage: usage(overrides),
  };
}

function textTurn(text: string): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: text },
    { type: 'text-end', id: 't1' },
    finishChunk(),
  ];
}

function toolCallTurn(
  calls: Array<{ toolCallId: string; toolName: string; input: string }>,
): LanguageModelV4StreamPart[] {
  return [
    { type: 'stream-start', warnings: [] },
    ...calls.map(call => ({
      type: 'tool-call' as const,
      toolCallId: call.toolCallId,
      toolName: call.toolName,
      input: call.input,
    })),
    {
      type: 'finish',
      finishReason: { unified: 'tool-calls', raw: undefined },
      usage: usage(),
    },
  ];
}

function makeSpec(
  toolName: string,
  policy?: Partial<PolicyOpsToolSpec['policy']>,
): PolicyOpsToolSpec {
  return {
    capabilityId: toolName.replace(/_/g, '.'),
    toolName,
    rpcMethod: null,
    description: `${toolName} test tool`,
    inputShape: {},
    policy: { write: false, bypassesApproval: false, ...policy },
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
    toolsContext: {} as Record<string, AgentToolContext>,
    specs,
    specByToolName: new Map(specs.map(spec => [spec.toolName, spec])),
    declarations: [],
    equipped: createEquippedToolsController('chat-loop-test'),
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
  const calls: unknown[] = [];
  let step = 0;
  const model = new MockLanguageModelV4({
    doStream: async (options) => {
      calls.push(options);
      const chunks = stepChunks[step] ?? textTurn(`(extra step ${step})`);
      step += 1;
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
  return { model, calls, stepCount: () => step };
}

function makeUi(assistantMsgId = 'assistant-1') {
  const messages = new Map<string, ChatMessage>();
  messages.set(assistantMsgId, {
    id: assistantMsgId,
    role: 'assistant',
    content: '',
    timestamp: 0,
  });
  const added: ChatMessage[] = [];
  return {
    messages,
    added,
    callbacks: {
      addMessageToSession: (_sessionId: string, message: ChatMessage) => {
        messages.set(message.id, message);
        added.push(message);
      },
      updateMessageById: (
        _sessionId: string,
        messageId: string,
        updater: (msg: ChatMessage) => ChatMessage,
      ) => {
        const existing = messages.get(messageId)
          ?? { id: messageId, role: 'assistant' as const, content: '', timestamp: 0 };
        messages.set(messageId, updater(existing));
      },
    },
  };
}

interface RunOverrides {
  stalled?: 'first' | 'idle' | 'connect';
  permissionMode?: AIPermissionMode;
  maxSteps?: number;
  bundle?: PolicyOpsToolsBundle;
  middleware?: MiddlewareBase[];
  messages?: ModelMessage[];
  signal?: AbortSignal;
  requestApproval?: (
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    chatSessionId?: string,
    timeoutMs?: number,
    capabilityId?: string,
    backend?: string,
  ) => Promise<boolean>;
  assistantMsgId?: string;
}

async function runLoop(
  stepChunks: LanguageModelV4StreamPart[][],
  overrides: RunOverrides = {},
) {
  const events: AgentEvent[] = [];
  const ui = makeUi(overrides.assistantMsgId);
  const { model, calls, stepCount } = makeModel(stepChunks);
  const result = await runPolicyOpsLoop({
    model: overrides.stalled ? new MockLanguageModelV4({ doStream: async () => {
      if (overrides.stalled === 'connect') return new Promise<never>(() => {});
      return { stream: new ReadableStream<LanguageModelV4StreamPart>({ start(controller) {
        controller.enqueue({ type: 'stream-start', warnings: [] });
        if (overrides.stalled === 'idle') {
          controller.enqueue({ type: 'text-delta', id: 'partial', delta: 'partial' });
          controller.enqueue({ type: 'tool-call', toolCallId: 'never', toolName: 'test', input: '{}' });
        }
      } }) };
    } }) : model as never,
    ...(overrides.stalled ? { modelTimeouts: { firstMs: 30, idleMs: 30 } } : {}),
    systemInstructions: 'You are 浑天 huntian-AI.',
    toolsBundle: overrides.bundle ?? makeBundle([], {}),
    messages: overrides.messages ?? [{ role: 'user', content: 'hello' }],
    signal: overrides.signal ?? new AbortController().signal,
    maxSteps: overrides.maxSteps ?? 8,
    modelId: 'test-model',
    providerId: 'test-provider',
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    assistantMsgId: overrides.assistantMsgId ?? 'assistant-1',
    permissionMode: overrides.permissionMode ?? 'auto',
    runtimeContext: createInitialAgentRuntimeContext({
      chatSessionId: 'chat-1',
      turnId: 'turn-1',
      permissionMode: overrides.permissionMode ?? 'auto',
      scopeType: 'global',
    }),
    ...(overrides.middleware ? { middleware: overrides.middleware } : {}),
    ...(overrides.requestApproval ? { requestApproval: overrides.requestApproval as never } : {}),
    emit: event => { events.push({ backend: 'policy-ops', ...event } as AgentEvent); },
    ui: ui.callbacks,
  });
  return { result, events, ui, calls, stepCount };
}

// --- spec §11 required cases ----------------------------------------------

test('text-only turn streams deltas and completes', async () => {
  const { result, events, ui } = await runLoop([textTurn('Hello from 浑天')]);

  assert.equal(result.reason, 'completed');
  const deltas = events.filter(e => e.type === 'model_delta');
  assert.equal(deltas.length, 1);
  assert.equal((deltas[0] as { text: string }).text, 'Hello from 浑天');
  assert.ok(events.some(e => e.type === 'model_call_start'));
  assert.ok(events.some(e => e.type === 'step_end'));
  assert.ok(!events.some(e => e.type === 'turn_end'));
  assert.equal(ui.messages.get('assistant-1')?.content, 'Hello from 浑天');
});

test('tool turn executes the tool, appends the result, and calls the model again', async () => {
  const executed: Array<Record<string, unknown>> = [];
  const bundle = makeBundle(
    [makeSpec('terminal_execute')],
    {
      terminal_execute: {
        execute: async (args) => {
          executed.push(args);
          return 'file1\nfile2';
        },
      },
    },
  );
  const { result, events, calls, stepCount } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'call-1', toolName: 'terminal_execute', input: '{"command":"ls"}' }]),
      textTurn('done'),
    ],
    { bundle },
  );

  assert.equal(result.reason, 'completed');
  assert.equal(stepCount(), 2);
  assert.deepEqual(executed, [{ command: 'ls' }]);
  assert.ok(events.some(e => e.type === 'tool_call' && (e as { toolName: string }).toolName === 'terminal_execute'));
  const toolResultEvents = events.filter(e => e.type === 'tool_result');
  assert.equal(toolResultEvents.length, 1);
  assert.ok(events.some(event => event.type === 'step_end' && (event.modelMs ?? -1) >= 0));
  assert.ok(toolResultEvents.some(event => event.type === 'tool_result' && (event.executionMs ?? -1) >= 0));
  assert.equal((toolResultEvents[0] as { result: string }).result, 'file1\nfile2');
  assert.equal((toolResultEvents[0] as { isError?: boolean }).isError, false);

  // Pairing invariant: assistant tool-call message followed by a role:'tool'
  // message carrying the matching tool-result.
  const assistantIdx = result.messages.findIndex(m => m.role === 'assistant');
  assert.ok(assistantIdx >= 0);
  const toolMsg = result.messages[assistantIdx + 1];
  assert.equal(toolMsg.role, 'tool');
  const content = toolMsg.content as Array<{ type: string; toolCallId: string; output: { type: string; value?: unknown } }>;
  assert.equal(content.length, 1);
  assert.equal(content[0].toolCallId, 'call-1');
  assert.deepEqual(content[0].output, { type: 'text', value: 'file1\nfile2' });

  // The second model call replays the assistant + tool messages.
  const secondPrompt = (calls[1] as { prompt: Array<{ role: string }> }).prompt;
  assert.equal(secondPrompt[secondPrompt.length - 1].role, 'tool');
  assert.equal(secondPrompt[secondPrompt.length - 2].role, 'assistant');
});

test('an unchanged failed plan stops repeat proposals with paired results, not a budget error', async () => {
  const store = new OpsPlanStore();
  store.set({
    id: 'old', chatSessionId: 'chat-1', goal: 'Example', status: 'executing', createdAt: 1, updatedAt: 1,
    steps: [
      { id: 'one', title: 'Completed', hosts: [], dependsOn: [], status: 'done' },
      { id: 'two', title: 'Failed', hosts: [], dependsOn: ['one'], status: 'failed' },
      { id: 'three', title: 'Blocked', hosts: [], dependsOn: ['two'], status: 'skipped' },
    ],
  });
  const original = store.get('chat-1');
  let executed = 0;
  const denied: string[] = [];
  const middleware = createPlanModeMiddleware({
    planStore: store,
    pausedPlanNotice: () => 'Review the paused plan.',
    onDenial: ctx => denied.push(ctx.call.toolCallId),
  });
  const bundle = makeBundle([], {
    plan_propose: { execute: async () => { executed++; return 'unexpected'; } },
  });
  const { result, events, stepCount } = await runLoop([
    toolCallTurn([{ toolCallId: 'p1', toolName: 'plan_propose', input: '{}' }]),
    toolCallTurn([{ toolCallId: 'p2', toolName: 'plan_propose', input: '{"goal":"replacement"}' }]),
    textTurn('must not request another model response'),
  ], { bundle, middleware: [middleware] });
  assert.equal(executed, 0);
  assert.deepEqual(denied, ['p1', 'p2']);
  assert.equal(stepCount(), 2);
  assert.equal(result.stepLimitReached, false);
  assert.equal(store.get('chat-1'), original);
  assert.deepEqual(events.flatMap(e => e.type === 'tool_result' ? [e.toolCallId] : []), denied);
  assert.ok(!events.some(e => e.type === 'tool_result' && e.executionMs != null));
  assert.deepEqual(result.messages.map(m => m.role), ['user', 'assistant', 'tool', 'assistant', 'tool', 'assistant']);
  assert.deepEqual(result.messages.at(-1)?.content, [{ type: 'text', text: 'Review the paused plan.' }]);
});

test('unchanged reads stop without a fourth request; argument order and call ids are irrelevant', async () => {
  let reads = 0;
  const bundle = makeBundle([makeSpec('sftp_stat')], {
    sftp_stat: { execute: async () => { reads++; return { ok: true, size: 7 }; } },
  });
  const { result, events, stepCount, ui } = await runLoop(Array.from({ length: 5 }, (_, i) => toolCallTurn([{
    toolCallId: `read-${i}`, toolName: 'sftp_stat',
    input: i % 2 ? '{"path":"/private","sessionId":"a"}' : '{"sessionId":"a","path":"/private"}',
  }])), { bundle });
  assert.equal(reads, 3);
  assert.equal(stepCount(), 3);
  assert.equal(result.reason, 'error');
  assert.equal(result.stepLimitReached, false);
  assert.equal(result.messages.filter(m => m.role === 'tool').length, 3);
  assert.equal(events.filter(e => e.type === 'tool_result').length, 3);
  assert.ok(events.some(e => e.type === 'error' && e.code === 'NO_PROGRESS'));
  const last = ui.messages.get(ui.added.at(-1)!.id)!;
  assert.match(last.content, /no progress/i);
  assert.doesNotMatch(last.content, /private/);
});

test('same failed write is not retried; the rest of the step still gets paired results', async () => {
  let writes = 0;
  const bundle = makeBundle([makeSpec('sftp_write', { write: true })], {
    sftp_write: { execute: async () => { writes++; throw new Error('connection lost'); } },
  });
  const call = (id: string, path: string) => ({ toolName: 'sftp_write', toolCallId: id, input: JSON.stringify({ path, sessionId: 'a' }) });
  const { result, events, stepCount } = await runLoop([
    toolCallTurn([call('one', 'p')]), toolCallTurn([call('two', 'p'), call('three', 'q')]), textTurn('unexpected'),
  ], { bundle });
  assert.equal(writes, 1);
  assert.equal(stepCount(), 2);
  assert.equal(result.reason, 'error');
  assert.deepEqual(events.flatMap(e => e.type === 'tool_result' ? [e.toolCallId] : []), ['one', 'two', 'three']);
});

test('changing targets, offsets, fresh evidence and legitimate polling keep the turn moving', async () => {
  let n = 0;
  const bundle = makeBundle([makeSpec('sftp_stat'), makeSpec('terminal_poll')], {
    sftp_stat: { execute: async args => args.changing ? ++n : 'same' },
    terminal_poll: { execute: async () => ({ status: 'running' }) },
  });
  const chunks = ['target', 'offset', 'changing', 'poll'].flatMap(kind => Array.from({ length: 5 }, (_, i) => toolCallTurn([{
    toolName: kind === 'poll' ? 'terminal_poll' : 'sftp_stat', toolCallId: `${kind}-${i}`,
    input: JSON.stringify(kind === 'poll' ? { jobId: 'j' } : kind === 'changing' ? { changing: true } : { [kind]: i }),
  }])));
  const { result, stepCount } = await runLoop([...chunks, textTurn('done')], { bundle, maxSteps: 24 });
  assert.equal(result.reason, 'completed');
  assert.equal(stepCount(), 21);
});

test('a short repeating sequence stops, but a fresh result breaks the cycle', async () => {
  const bundle = makeBundle([makeSpec('read')], { read: { execute: async args => args } });
  const calls = ['a', 'b', 'a', 'b', 'c', 'a', 'b', 'a', 'b', 'a', 'b'].map((path, i) =>
    toolCallTurn([{ toolName: 'read', toolCallId: `call-${i}`, input: JSON.stringify({ path }) }]));
  const { result, stepCount } = await runLoop([...calls, textTurn('not reached')], { bundle, maxSteps: 14 });
  assert.equal(stepCount(), 11);
  assert.equal(result.reason, 'error');
});

test('a turn that stops asking for tools is not step-limited', async () => {
  const { result } = await runLoop([textTurn('All done.')]);

  assert.equal(result.reason, 'completed');
  assert.equal(result.stepLimitReached, false);
});

test('a turn that runs out of steps says so', async () => {
  // The model keeps asking for tools, so the turn never finished — it ran out
  // of budget. A caller that reports the turn's outcome has to be able to
  // tell that apart from a turn the model ended itself.
  const bundle = makeBundle(
    [makeSpec('terminal_execute')],
    { terminal_execute: { execute: async () => 'ok' } },
  );
  const { result, stepCount } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'call-1', toolName: 'terminal_execute', input: '{"command":"ls"}' }]),
      toolCallTurn([{ toolCallId: 'call-2', toolName: 'terminal_execute', input: '{"command":"ls"}' }]),
    ],
    { bundle, maxSteps: 2 },
  );

  assert.equal(result.reason, 'completed');
  assert.equal(stepCount(), 2);
  assert.equal(result.stepLimitReached, true);
});

test('every tool-call keeps a paired tool-result, including for parallel calls', async () => {
  const bundle = makeBundle(
    [makeSpec('echo')],
    { echo: { execute: async args => `echo:${String(args.text)}` } },
  );
  const { result } = await runLoop(
    [
      toolCallTurn([
        { toolCallId: 'c1', toolName: 'echo', input: '{"text":"a"}' },
        { toolCallId: 'c2', toolName: 'echo', input: '{"text":"b"}' },
      ]),
      textTurn('done'),
    ],
    { bundle },
  );

  const callIds: string[] = [];
  const resultIds: string[] = [];
  for (const message of result.messages) {
    if (message.role === 'assistant' && Array.isArray(message.content)) {
      for (const part of message.content as Array<{ type: string; toolCallId?: string }>) {
        if (part.type === 'tool-call') callIds.push(part.toolCallId!);
      }
    }
    if (message.role === 'tool') {
      for (const part of message.content as Array<{ toolCallId: string }>) {
        resultIds.push(part.toolCallId);
      }
    }
  }
  assert.deepEqual(resultIds, callIds);
  assert.deepEqual(callIds, ['c1', 'c2']);
});

test('provider results are paired once and never dispatch a matching local tool', async () => {
  let local = 0;
  const bundle = makeBundle([makeSpec('echo')], { echo: { execute: async () => { local++; return 'local'; } } });
  const { events, result } = await runLoop([[
    { type: 'tool-call', toolCallId: 'remote', toolName: 'echo', input: '{}', providerExecuted: true },
    { type: 'tool-result', toolCallId: 'remote', toolName: 'echo', result: 'remote' },
    { type: 'tool-call', toolCallId: 'local', toolName: 'echo', input: '{}' },
    finishChunk(),
  ], textTurn('done')], { bundle });
  assert.equal(local, 1);
  assert.deepEqual(events.flatMap(e => e.type === 'tool_result' ? [e.toolCallId] : []), ['remote', 'local']);
  assert.equal(result.messages.find(m => m.role === 'tool')?.content.length, 2);
});

test('aborted signal stops the loop with reason aborted', async () => {
  const controller = new AbortController();
  controller.abort();
  const { result, events, stepCount } = await runLoop([textTurn('never')], {
    signal: controller.signal,
  });

  assert.equal(result.reason, 'aborted');
  assert.equal(stepCount(), 0);
  assert.equal(events.filter(e => e.type === 'model_delta').length, 0);
});

test('nested V4 usage maps to flat AgentEvent usage', async () => {
  const { result, events } = await runLoop([[
    { type: 'stream-start', warnings: [] },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: 'hi' },
    { type: 'text-end', id: 't1' },
    {
      type: 'finish',
      finishReason: { unified: 'stop', raw: undefined },
      usage: usage({ inputTotal: 100, cacheRead: 40, outputTotal: 20, reasoning: 7 }),
    },
  ]]);

  assert.deepEqual(result.usage, {
    promptTokens: 100,
    cachedPromptTokens: 40,
    completionTokens: 20,
    reasoningTokens: 7,
    totalTokens: 120,
  });
  const usageEvent = events.find(e => e.type === 'usage') as {
    promptTokens: number; cachedPromptTokens?: number; completionTokens: number;
    reasoningTokens?: number; totalTokens: number; estimated?: boolean;
  } | undefined;
  assert.ok(usageEvent);
  assert.equal(usageEvent.promptTokens, 100);
  assert.equal(usageEvent.cachedPromptTokens, 40);
  assert.equal(usageEvent.completionTokens, 20);
  assert.equal(usageEvent.reasoningTokens, 7);
  assert.equal(usageEvent.totalTokens, 120);
  assert.equal(usageEvent.estimated, false);
});

test('usage leaves that are undefined coalesce to zero and omit optional fields', async () => {
  const { result } = await runLoop([textTurn('hi')]);
  assert.deepEqual(result.usage, {
    promptTokens: 10,
    completionTokens: 5,
    totalTokens: 15,
  });
});

test('malformed tool input yields an error tool-result and the loop continues', async () => {
  let executed = 0;
  const bundle = makeBundle(
    [makeSpec('terminal_execute')],
    { terminal_execute: { execute: async () => { executed += 1; return 'ok'; } } },
  );
  const { result, events, stepCount } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'call-bad', toolName: 'terminal_execute', input: '{not json' }]),
      textTurn('recovered'),
    ],
    { bundle },
  );

  assert.equal(executed, 0);
  assert.equal(stepCount(), 2);
  assert.equal(result.reason, 'completed');

  const assistantIdx = result.messages.findIndex(m => m.role === 'assistant');
  const toolMsg = result.messages[assistantIdx + 1];
  assert.equal(toolMsg.role, 'tool');
  const content = toolMsg.content as Array<{ toolCallId: string; output: { type: string; value?: string } }>;
  assert.equal(content.length, 1);
  assert.equal(content[0].toolCallId, 'call-bad');
  assert.equal(content[0].output.type, 'error-text');
  assert.match(content[0].output.value ?? '', /not valid JSON/);

  const toolResultEvent = events.find(e => e.type === 'tool_result') as { isError?: boolean };
  assert.equal(toolResultEvent.isError, true);
  // UI still shows the failure so the transcript stays replayable.
  const toolUiMessages = Array.from(result.messages).filter(m => m.role === 'tool');
  assert.equal(toolUiMessages.length, 1);
});

test('maxSteps caps the number of model calls', async () => {
  const bundle = makeBundle(
    [makeSpec('echo')],
    { echo: { execute: async () => 'ok' } },
  );
  const endless = Array.from({ length: 5 }, (_, i) => toolCallTurn([
    { toolCallId: `c-${i}`, toolName: 'echo', input: '{}' },
  ]));
  const { stepCount } = await runLoop(endless, { bundle, maxSteps: 2 });
  assert.equal(stepCount(), 2);
});

// --- permission gate (Phase 2 mode-based; Phase 3 swaps in the engine) -----

test('observer mode denies write tools without executing them', async () => {
  let executed = 0;
  const bundle = makeBundle(
    [makeSpec('sftp_write', { write: true })],
    { sftp_write: { execute: async () => { executed += 1; return 'ok'; } } },
  );
  const { result, events } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'c1', toolName: 'sftp_write', input: '{}' }]),
      textTurn('done'),
    ],
    { bundle, permissionMode: 'observer' },
  );

  assert.equal(executed, 0);
  const toolMsg = result.messages.find(m => m.role === 'tool');
  const content = toolMsg?.content as Array<{ output: { type: string; reason?: string } }>;
  assert.equal(content[0].output.type, 'execution-denied');
  assert.match(content[0].output.reason ?? '', /Observer mode/);
  const toolResultEvent = events.find(e => e.type === 'tool_result') as { isError?: boolean };
  assert.equal(toolResultEvent.isError, true);
});

test('confirm mode routes write tools through the injectable approval gate', async () => {
  const approvals: Array<{ toolCallId: string; toolName: string; capabilityId?: string; backend?: string }> = [];
  let executed = 0;
  const bundle = makeBundle(
    [makeSpec('sftp_write', { write: true })],
    { sftp_write: { execute: async () => { executed += 1; return 'written'; } } },
  );
  const requestApproval = async (
    toolCallId: string,
    toolName: string,
    _args: Record<string, unknown>,
    _chatSessionId?: string,
    _timeoutMs?: number,
    capabilityId?: string,
    backend?: string,
  ) => {
    approvals.push({ toolCallId, toolName, capabilityId, backend });
    return true;
  };
  const { result } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'c1', toolName: 'sftp_write', input: '{}' }]),
      textTurn('done'),
    ],
    { bundle, permissionMode: 'confirm', requestApproval },
  );

  assert.equal(executed, 1);
  assert.deepEqual(approvals, [{
    toolCallId: 'c1',
    toolName: 'sftp_write',
    capabilityId: 'sftp.write',
    backend: 'policy-ops',
  }]);
  const toolMsg = result.messages.find(m => m.role === 'tool');
  const content = toolMsg?.content as Array<{ output: { type: string; value?: string } }>;
  assert.deepEqual(content[0].output, { type: 'text', value: 'written' });
});

test('stop during approval cancels queued calls and preserves result pairing even if approval just won', async () => {
  for (const approveFirst of [false, true]) {
    const controller = new AbortController();
    const requested: string[] = [];
    let executed = 0;
    const bundle = makeBundle(
      [makeSpec('sftp_write', { write: true })],
      { sftp_write: { execute: async () => { executed += 1; return 'written'; } } },
    );
    const ids = [`first-${approveFirst}`, `queued-${approveFirst}`];
    const unsubscribe = onApprovalRequest(({ toolCallId }) => {
      requested.push(toolCallId);
      queueMicrotask(() => {
        if (toolCallId !== ids[0]) return resolveApproval(toolCallId, false);
        if (approveFirst) resolveApproval(toolCallId, true);
        void stopAgentTurn({ chatSessionId: 'chat-1', abortController: controller });
        resolveApproval(toolCallId, true);
      });
    });
    try {
      const { result, events, stepCount } = await runLoop(
        [toolCallTurn(ids.map(toolCallId => ({ toolCallId, toolName: 'sftp_write', input: '{}' })))],
        { bundle, permissionMode: 'confirm', signal: controller.signal },
      );
      assert.equal(result.reason, 'aborted');
      assert.equal(stepCount(), 1);
      assert.deepEqual(requested, [ids[0]]);
      assert.equal(executed, 0);
      assert.ok(ids.every(id => !hasPendingApproval(id)));
      const results = events.filter(event => event.type === 'tool_result');
      assert.deepEqual(results.map(event => event.toolCallId), ids);
      assert.ok(results.every(event => event.isError && event.executionMs == null));
      const message = result.messages.at(-1);
      assert.ok(message?.role === 'tool');
      assert.deepEqual(message.content.map(part => part.type === 'tool-result' && part.toolCallId), ids);
    } finally {
      unsubscribe();
    }
  }
});

test('confirm mode denial produces an execution-denied result', async () => {
  let executed = 0;
  const bundle = makeBundle(
    [makeSpec('sftp_write', { write: true })],
    { sftp_write: { execute: async () => { executed += 1; return 'ok'; } } },
  );
  const { result } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'c1', toolName: 'sftp_write', input: '{}' }]),
      textTurn('done'),
    ],
    {
      bundle,
      permissionMode: 'confirm',
      requestApproval: async () => false,
    },
  );

  assert.equal(executed, 0);
  const toolMsg = result.messages.find(m => m.role === 'tool');
  const content = toolMsg?.content as Array<{ output: { type: string; reason?: string } }>;
  assert.equal(content[0].output.type, 'execution-denied');
  assert.match(content[0].output.reason ?? '', /denied/i);
});

test('unknown tools produce an error tool-result instead of throwing', async () => {
  const { result, stepCount } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'c1', toolName: 'no_such_tool', input: '{}' }]),
      textTurn('done'),
    ],
  );

  assert.equal(stepCount(), 2);
  const toolMsg = result.messages.find(m => m.role === 'tool');
  const content = toolMsg?.content as Array<{ output: { type: string; value?: string } }>;
  assert.equal(content[0].output.type, 'error-text');
  assert.match(content[0].output.value ?? '', /Unknown tool "no_such_tool"/);
});

test('tool exceptions become error tool-results and the loop continues', async () => {
  const bundle = makeBundle(
    [makeSpec('boom')],
    { boom: { execute: async () => { throw new Error('kaboom'); } } },
  );
  const { result, stepCount } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'c1', toolName: 'boom', input: '{}' }]),
      textTurn('done'),
    ],
    { bundle },
  );

  assert.equal(stepCount(), 2);
  const toolMsg = result.messages.find(m => m.role === 'tool');
  const content = toolMsg?.content as Array<{ output: { type: string; value?: string } }>;
  assert.equal(content[0].output.type, 'error-text');
  assert.match(content[0].output.value ?? '', /kaboom/);
});

test('stream error part emits an error event and stops the loop', async () => {
  const { result, events, ui, stepCount } = await runLoop([
    [
      { type: 'stream-start', warnings: [] },
      { type: 'text-start', id: 't1' },
      { type: 'text-delta', id: 't1', delta: 'partial' },
      { type: 'text-end', id: 't1' },
      { type: 'error', error: new Error('Provider returned HTTP 500') },
    ],
    textTurn('should not run'),
  ]);

  assert.equal(stepCount(), 1);
  assert.ok(events.some(e => e.type === 'error'));
  const errorMessages = Array.from(ui.messages.values()).filter(m => m.errorInfo);
  assert.equal(errorMessages.length, 1);
  assert.equal(ui.messages.get('assistant-1')?.content, 'partial');
  assert.equal(result.reason, 'error');
  assert.equal(result.stepLimitReached, false);
});

test('reasoning deltas are streamed and replayed with provider options', async () => {
  const { result, events } = await runLoop([[
    { type: 'stream-start', warnings: [] },
    { type: 'reasoning-start', id: 'r1', providerMetadata: { openai: { itemId: 'rs_1' } } },
    { type: 'reasoning-delta', id: 'r1', delta: 'thinking', providerMetadata: { openai: { itemId: 'rs_1' } } },
    { type: 'reasoning-end', id: 'r1', providerMetadata: { openai: { itemId: 'rs_1' } } },
    { type: 'text-start', id: 't1' },
    { type: 'text-delta', id: 't1', delta: 'answer' },
    { type: 'text-end', id: 't1' },
    finishChunk(),
  ]]);

  assert.ok(events.some(e => e.type === 'reasoning_delta'));
  const assistant = result.messages.find(m => m.role === 'assistant');
  const parts = assistant?.content as Array<{ type: string; text?: string; providerOptions?: Record<string, unknown> }>;
  assert.equal(parts[0].type, 'reasoning');
  assert.equal(parts[0].text, 'thinking');
  assert.deepEqual(parts[0].providerOptions, { openai: { itemId: 'rs_1' } });
  assert.equal(parts[1].type, 'text');
  assert.equal(parts[1].text, 'answer');
  assert.equal(result.messages.filter(m => m.role === 'assistant').length, 1);
});

test('tool messages split the UI transcript into continuation assistant messages', async () => {
  const bundle = makeBundle(
    [makeSpec('echo')],
    { echo: { execute: async () => 'ok' } },
  );
  const { ui } = await runLoop(
    [
      toolCallTurn([{ toolCallId: 'c1', toolName: 'echo', input: '{}' }]),
      textTurn('final answer'),
    ],
    { bundle },
  );

  const roles = Array.from(ui.messages.values()).map(m => m.role);
  assert.ok(roles.includes('tool'));
  const continuation = Array.from(ui.messages.values())
    .filter(m => m.role === 'assistant' && m.id !== 'assistant-1');
  assert.equal(continuation.length, 1);
  assert.equal(continuation[0].content, 'final answer');
  const toolMessage = Array.from(ui.messages.values()).find(m => m.role === 'tool');
  assert.deepEqual(toolMessage?.toolResults, [{ toolCallId: 'c1', content: 'ok', isError: false }]);
});

test('a stalled model distinguishes first output from idle and never dispatches an unfinished tool turn', async () => {
  for (const stalled of ['connect', 'first', 'idle'] as const) {
    const { result, events, ui } = await runLoop([], { stalled });
    assert.equal(result.reason, 'error');
    const error = events.find(e => e.type === 'error');
    assert.equal(error?.code, stalled === 'idle' ? 'MODEL_IDLE_TIMEOUT' : 'MODEL_FIRST_TIMEOUT');
    assert.equal(ui.added.at(-1)?.errorInfo?.type, 'timeout');
    assert.ok(!events.some(e => e.type === 'tool_result'));
    if (stalled === 'idle') {
      assert.equal(ui.messages.get('assistant-1')?.content, 'partial');
      assert.deepEqual(ui.messages.get('assistant-1')?.toolCalls, []);
      assert.equal(ui.added.at(-1)?.errorInfo?.retryable, false);
    }
  }
});
