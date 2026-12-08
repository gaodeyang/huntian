import test from 'node:test';
import assert from 'node:assert/strict';
import { MockLanguageModelV4, simulateReadableStream } from 'ai/test';
import type { LanguageModelV4StreamPart, LanguageModelV4Usage } from '@ai-sdk/provider';

import { runPolicyOpsLoop } from './policyOpsLoop';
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
  permissionMode?: AIPermissionMode;
  maxSteps?: number;
  bundle?: PolicyOpsToolsBundle;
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
    model: model as never,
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
  assert.equal(result.reason, 'completed');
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
