import assert from 'node:assert/strict';
import test from 'node:test';
import { AgentRuntime } from './agentRuntime';
import { TraceStore } from './traceStore';
import { SessionStateStore } from './sessionState';
import type { TurnDriver, TurnDriverContext, TurnInput } from './turnDrivers/types';

class MockTurnDriver implements TurnDriver {
  readonly backend = 'policy-ops' as const;
  readonly runs: TurnInput[] = [];

  async run(input: TurnInput, ctx: TurnDriverContext): Promise<void> {
    this.runs.push(input);
    ctx.emit({
      id: 'model-delta-1',
      type: 'model_delta',
      text: 'hello',
    } as import('./types').AgentEvent);
    if (input.signal.aborted) return;
  }

  abort(): void {}
}

test('AgentRuntime clearChatSession releases its trace history', () => {
  const traceStore = new TraceStore();
  const runtime = new AgentRuntime({ drivers: [new MockTurnDriver()], traceStore });
  traceStore.append({
    id: 'trace-clear-1',
    type: 'turn_start',
    sessionId: 'chat-clear',
    turnId: 'turn-clear',
    timestamp: Date.now(),
    backend: 'policy-ops',
  });

  runtime.clearChatSession('chat-clear');
  assert.equal(traceStore.getEvents('chat-clear').length, 0);
  assert.equal(traceStore.getCompactions('chat-clear').length, 0);
});

test('AgentRuntime runTurn emits turn lifecycle and records trace', async () => {
  const traceStore = new TraceStore();
  const driver = new MockTurnDriver();
  const runtime = new AgentRuntime({ drivers: [driver], traceStore });
  const events: string[] = [];
  runtime.subscribe(event => events.push(event.type));

  const controller = new AbortController();
  const result = await runtime.runTurn({
    backend: 'policy-ops',
    chatSessionId: 'chat-1',
    sendScopeKey: 'chat-1',
    userText: 'hi',
    signal: controller.signal,
    currentSession: undefined,
    assistantMsgId: 'assistant-1',
    context: {
      activeProvider: undefined,
      activeModelId: '',
      scopeType: 'terminal',
      globalPermissionMode: 'confirm',
      terminalSessions: [],
      autoTitleSession: () => {},
    },
    maxIterations: 5,
    ui: {
      addMessageToSession: () => {},
      updateLastMessage: () => {},
      updateMessageById: () => {},
      reportStreamError: () => {},
      setStreamingForScope: () => {},
    },
  });

  assert.equal(result.reason, 'completed');
  assert.equal(driver.runs.length, 1);
  assert.deepEqual(events, ['turn_start', 'model_delta', 'turn_end']);
  assert.equal(traceStore.getEvents('chat-1').length, 3);
});

test('a handled driver failure ends the turn with error, not completion', async () => {
  const traceStore = new TraceStore();
  const runtime = new AgentRuntime({ traceStore, drivers: [{
    backend: 'policy-ops',
    async run(_input, ctx) { ctx.outcome!.failed = true; },
  }] });
  const result = await runtime.runTurn({
    backend: 'policy-ops', chatSessionId: 'failed', userText: 'hello', signal: new AbortController().signal,
  } as TurnInput);
  assert.equal(result.reason, 'error');
  const end = traceStore.getEvents('failed').at(-1);
  assert.ok(end?.type === 'turn_end' && end.reason === 'error');
});

test('AgentRuntime records session state from tool call and result events', async () => {
  class ToolTurnDriver implements TurnDriver {
    readonly backend = 'policy-ops' as const;
    async run(_input: TurnInput, ctx: TurnDriverContext): Promise<void> {
      ctx.emit({
        id: 'secret-call',
        type: 'tool_call',
        backend: ctx.backend, sessionId: ctx.chatSessionId, timestamp: Date.now(),
        toolCallId: 'call-secret',
        toolName: 'terminal_execute',
        args: { sessionId: 'sess-1', command: 'curl -H "Authorization: Bearer secret_token_123456" https://example.test --password swordfish' },
      } as import('./types').AgentEvent);
      ctx.emit({
        id: 'tool-call-1',
        type: 'tool_call',
        backend: ctx.backend, sessionId: ctx.chatSessionId, timestamp: Date.now(),
        toolCallId: 'call-1',
        toolName: 'terminal_execute',
        args: { sessionId: 'sess-1', command: 'uptime' },
      } as import('./types').AgentEvent);
      ctx.emit({
        id: 'tool-result-1',
        type: 'tool_result',
        toolCallId: 'call-1',
        result: 'ok',
        isError: false,
      } as import('./types').AgentEvent);
    }
    abort(): void {}
  }

  const sessionStateStore = new SessionStateStore();
  const runtime = new AgentRuntime({ drivers: [new ToolTurnDriver()], sessionStateStore });
  const resultNames: Array<string | undefined> = [];
  runtime.subscribe((event) => { if (event.type === 'tool_result') resultNames.push(event.toolName); });
  await runtime.runTurn({
    backend: 'policy-ops',
    chatSessionId: 'chat-tool',
    sendScopeKey: 'chat-tool',
    userText: 'check uptime',
    signal: new AbortController().signal,
    currentSession: undefined,
    assistantMsgId: 'assistant-1',
    context: {
      activeProvider: undefined,
      activeModelId: '',
      scopeType: 'terminal',
      globalPermissionMode: 'confirm',
      terminalSessions: [],
      autoTitleSession: () => {},
    },
    maxIterations: 5,
    ui: {
      addMessageToSession: () => {},
      updateLastMessage: () => {},
      updateMessageById: () => {},
      reportStreamError: () => {},
      setStreamingForScope: () => {},
    },
  });

  assert.deepEqual(resultNames, ['terminal_execute'], 'listeners receive the same per-turn name resolution as session state');
  const text = sessionStateStore.toReinjectionText('chat-tool');
  assert.ok(text?.includes('uptime'));
  assert.ok(text?.includes('check uptime'));
});

test('AgentRuntime keeps terminal output when session close reports failure', async () => {
  class FailedCloseDriver implements TurnDriver {
    readonly backend = 'external-sdk' as const;
    async run(_input: TurnInput, ctx: TurnDriverContext): Promise<void> {
      ctx.emit({
        id: 'close-call',
        type: 'tool_call',
        backend: ctx.backend, sessionId: ctx.chatSessionId, timestamp: Date.now(),
        toolCallId: 'close-1',
        toolName: 'session_close',
        args: { sessionId: 'terminal-still-open' },
      } as import('./types').AgentEvent);
      ctx.emit({
        id: 'close-result',
        type: 'tool_result',
        toolCallId: 'close-1',
        result: JSON.stringify({ ok: false, error: 'close rejected' }),
        isError: false,
      } as import('./types').AgentEvent);
    }
    abort(): void {}
  }

  const runtime = new AgentRuntime({ drivers: [new FailedCloseDriver()] });
  const store = runtime.getToolOutputStore('chat-close-failed');
  const handle = store.store({
    chatSessionId: 'chat-close-failed',
    capabilityId: 'terminal.execute',
    sessionId: 'terminal-still-open',
    content: 'keep me',
  });
  await runtime.runTurn({
    backend: 'external-sdk',
    chatSessionId: 'chat-close-failed',
    agentConfig: { id: 'test', name: 'Test', command: 'test', enabled: true },
    attachedImages: [],
    userText: 'close it',
    signal: new AbortController().signal,
    assistantMsgId: 'assistant-close-failed',
    context: { terminalSessions: [], providers: [], toolIntegrationMode: 'mcp', permissionMode: 'confirm' },
    ui: {
      addMessageToSession: () => {},
      updateLastMessage: () => {},
      updateMessageById: () => {},
      reportStreamError: () => {},
      setStreamingForScope: () => {},
    },
  });

  assert.ok(store.get(handle.id, 'chat-close-failed'));
});

test('AgentRuntime redacts secrets before trace and listener fan-out', async () => {
  class SecretDriver implements TurnDriver {
    readonly backend = 'policy-ops' as const;
    async run(_input: TurnInput, ctx: TurnDriverContext): Promise<void> {
      ctx.emit({
        id: 'secret-result',
        type: 'tool_result',
        toolCallId: 'call-secret',
        toolName: 'terminal_execute',
        result: 'API_TOKEN=tok_live_1234567890',
      } as import('./types').AgentEvent);
    }
  }
  const traceStore = new TraceStore();
  const runtime = new AgentRuntime({ drivers: [new SecretDriver()], traceStore });
  const heard: string[] = [];
  runtime.subscribe(event => {
    if (event.type === 'tool_result') heard.push(event.result);
  });
  await runtime.runTurn({
    backend: 'policy-ops',
    chatSessionId: 'chat-secret',
    sendScopeKey: 'chat-secret',
    currentSession: undefined,
    userText: 'check',
    signal: new AbortController().signal,
    assistantMsgId: 'assistant-1',
    context: {
      activeProvider: undefined,
      activeModelId: '',
      scopeType: 'terminal',
      globalPermissionMode: 'confirm',
      terminalSessions: [],
      autoTitleSession: () => {},
    },
    maxIterations: 1,
    ui: {
      addMessageToSession: () => {}, updateLastMessage: () => {}, updateMessageById: () => {},
      reportStreamError: () => {}, setStreamingForScope: () => {},
    },
  });

  assert.doesNotMatch(JSON.stringify(traceStore.exportTrace('chat-secret')), /tok_live/);
  assert.doesNotMatch(JSON.stringify(traceStore.exportTrace('chat-secret')), /secret_token|swordfish/);
  assert.deepEqual(heard, ['API_TOKEN=[REDACTED]']);
});

test('AgentRuntime stopTurn delegates to active driver', async () => {
  const driver = new MockTurnDriver();
  const runtime = new AgentRuntime({ drivers: [driver] });
  await runtime.stopTurn('chat-2');
});

test('AgentRuntime delegates steering only while a compatible turn is active', async () => {
  let releaseRun: (() => void) | undefined;
  class SteeringDriver implements TurnDriver {
    readonly backend = 'policy-ops' as const;
    async run(): Promise<void> {
      await new Promise<void>(resolve => { releaseRun = resolve; });
    }
    async steer() {
      return { status: 'accepted' as const, assistantMessageId: 'assistant-next' };
    }
  }
  const runtime = new AgentRuntime({ drivers: [new SteeringDriver()] });
  const run = runtime.runTurn({
    backend: 'policy-ops',
    chatSessionId: 'chat-steer',
    sendScopeKey: 'chat-steer',
    userText: 'initial',
    signal: new AbortController().signal,
    currentSession: undefined,
    assistantMsgId: 'assistant-1',
    context: {
      activeProvider: undefined,
      activeModelId: '',
      scopeType: 'terminal',
      globalPermissionMode: 'confirm',
      terminalSessions: [],
      autoTitleSession: () => {},
    },
    maxIterations: 5,
    ui: {
      addMessageToSession: () => {},
      updateLastMessage: () => {},
      updateMessageById: () => {},
      reportStreamError: () => {},
      setStreamingForScope: () => {},
    },
  });
  await new Promise<void>(resolve => setImmediate(resolve));

  assert.deepEqual(await runtime.steerTurn({
    chatSessionId: 'chat-steer',
    userMessageId: 'user-1',
    userText: 'change',
    prompt: 'change',
    attachedImages: [],
  }), { status: 'accepted', assistantMessageId: 'assistant-next' });

  releaseRun?.();
  await run;
  assert.deepEqual(await runtime.steerTurn({
    chatSessionId: 'chat-steer',
    userMessageId: 'user-2',
    userText: 'too late',
    prompt: 'too late',
    attachedImages: [],
  }), { status: 'inactive' });
});

test('AgentRuntime runTurn rejects a concurrent start for the same session', async () => {
  let releaseFirst: (() => void) | undefined;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });

  class BusyMockDriver implements TurnDriver {
    readonly backend = 'policy-ops' as const;
    readonly runs: TurnInput[] = [];

    async run(input: TurnInput): Promise<void> {
      this.runs.push(input);
      await firstGate;
    }

    abort(): void {}
  }

  const driver = new BusyMockDriver();
  const runtime = new AgentRuntime({ drivers: [driver], traceStore: new TraceStore() });
  const ui = {
    addMessageToSession: () => {},
    updateLastMessage: () => {},
    updateMessageById: () => {},
    reportStreamError: () => {},
    setStreamingForScope: () => {},
  };

  const first = runtime.runTurn({
    backend: 'policy-ops',
    chatSessionId: 'chat-busy',
    sendScopeKey: 'scope',
    userText: 'one',
    signal: new AbortController().signal,
    currentSession: undefined,
    assistantMsgId: 'a1',
    context: {} as never,
    maxIterations: 1,
    bridge: null,
    ui,
  });

  await assert.rejects(
    () => runtime.runTurn({
      backend: 'policy-ops',
      chatSessionId: 'chat-busy',
      sendScopeKey: 'scope',
      userText: 'two',
      signal: new AbortController().signal,
      currentSession: undefined,
      assistantMsgId: 'a2',
      context: {} as never,
      maxIterations: 1,
      bridge: null,
      ui,
    }),
    (err: unknown) => err instanceof Error
      && (err as Error & { code?: string }).code === 'AGENT_TURN_BUSY',
  );

  releaseFirst?.();
  await first;
  assert.equal(driver.runs.length, 1);
});

test('only a matching plan reply, not a pending approval, check or unrelated turn, can be stopped by end', async () => {
  let emit!: TurnDriverContext['emit'];
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const runtime = new AgentRuntime({ traceStore: new TraceStore(), drivers: [{ backend: 'policy-ops',
    async run(_input, ctx) { emit = ctx.emit; await gate; },
  }] });
  const run = runtime.runTurn({ backend: 'policy-ops', chatSessionId: 'end', sendScopeKey: 'end', userText: 'test',
    signal: new AbortController().signal, assistantMsgId: 'a', currentSession: undefined, maxIterations: 1,
    context: {} as never, ui: {} as never });
  const state = () => runtime.planTurnState('end', 'p');
  const update = { id: 'e', type: 'plan_update', planId: 'p', itemId: 'p', status: 'failed', items: [] } as import('./types').AgentEvent;
  assert.equal(state(), 'busy');
  emit(update);
  assert.equal(state(), 'replying');
  assert.equal(runtime.planTurnState('end', 'other'), 'busy');
  const call = { id: 'call', toolCallId: 'check', toolName: 'plan_resume' };
  emit({ ...call, type: 'tool_call', args: {} } as import('./types').AgentEvent);
  assert.equal(state(), 'busy');
  emit({ ...call, type: 'tool_result', result: 'ok' } as import('./types').AgentEvent);
  assert.equal(state(), 'replying');
  release();
  await run;
  assert.equal(state(), 'idle');
  runtime.getSessionStateStore().mergePlan('end', [], 'new');
  emit(update);
  assert.equal(runtime.getSessionStateStore().get('end').planId, 'new');
});
