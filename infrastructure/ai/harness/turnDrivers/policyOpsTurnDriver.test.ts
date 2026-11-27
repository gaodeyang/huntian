import test from 'node:test';
import assert from 'node:assert/strict';

import { policyOpsTurnDriver } from './policyOps/policyOpsTurnDriver';
import { ToolOutputStore } from '../toolOutputStore';
import { ToolResultDedup } from '../toolResultDedup';
import { SessionStateStore } from '../sessionState';
import type { AgentEvent } from '../types';
import type { PolicyOpsTurnInput, TurnDriverContext, TurnUiCallbacks } from './types';

function buildInput(overrides?: Partial<PolicyOpsTurnInput>): {
  input: PolicyOpsTurnInput;
  ui: ReturnType<typeof buildUi>;
  titled: Array<{ sessionId: string; text: string }>;
} {
  const ui = buildUi();
  const titled: Array<{ sessionId: string; text: string }> = [];
  const input: PolicyOpsTurnInput = {
    backend: 'policy-ops',
    chatSessionId: 'chat-1',
    sendScopeKey: 'scope-1',
    userText: 'hello',
    signal: new AbortController().signal,
    currentSession: undefined,
    assistantMsgId: 'msg-1',
    context: {
      activeProvider: undefined,
      activeModelId: 'test-model',
      scopeType: 'global',
      globalPermissionMode: 'confirm',
      terminalSessions: [],
      autoTitleSession: (sessionId, text) => { titled.push({ sessionId, text }); },
    },
    maxIterations: 8,
    ui: ui.callbacks,
    ...overrides,
  };
  return { input, ui, titled };
}

function buildUi() {
  const updates: Array<{ messageId: string; content: string }> = [];
  const streaming: Array<[string, boolean]> = [];
  const errors: unknown[] = [];
  const callbacks: TurnUiCallbacks = {
    addMessageToSession: () => {},
    updateLastMessage: () => {},
    updateMessageById: (_sessionId, messageId, updater) => {
      const next = updater({ id: messageId, role: 'assistant', content: '', timestamp: 0 });
      updates.push({ messageId, content: next.content });
    },
    reportStreamError: (_sessionId, _signal, err) => { errors.push(err); },
    setStreamingForScope: (key, val) => { streaming.push([key, val]); },
  };
  return { callbacks, updates, streaming, errors };
}

function buildCtx(events: AgentEvent[]): TurnDriverContext {
  return {
    turnId: 'turn-1',
    chatSessionId: 'chat-1',
    sessionId: 'chat-1',
    backend: 'policy-ops',
    signal: new AbortController().signal,
    emit: (event) => { events.push({ backend: 'policy-ops', ...event } as AgentEvent); },
    toolOutputStore: new ToolOutputStore(),
    toolResultDedup: new ToolResultDedup(),
    sessionStateStore: new SessionStateStore(),
  };
}

test('driver declares the policy-ops backend', () => {
  assert.equal(policyOpsTurnDriver.backend, 'policy-ops');
});

test('missing provider reports a configuration error before streaming starts', async () => {
  const events: AgentEvent[] = [];
  const { input, ui, titled } = buildInput({ bridge: {} });
  await policyOpsTurnDriver.run(input, buildCtx(events));

  assert.equal(ui.errors.length, 1);
  assert.match(String(ui.errors[0]), /No AI provider configured/);
  assert.deepEqual(ui.streaming, []);
  assert.deepEqual(titled, []);
  assert.equal(events.filter(e => e.type === 'model_delta').length, 0);
});

test('driver rejects input for another backend', async () => {
  const events: AgentEvent[] = [];
  const foreign = {
    backend: 'external-sdk',
    chatSessionId: 'chat-1',
    sendScopeKey: 'scope-1',
    userText: 'hello',
    signal: new AbortController().signal,
    currentSession: undefined,
    assistantMsgId: 'msg-1',
    context: {},
    maxIterations: 8,
    ui: buildUi().callbacks,
  } as unknown as PolicyOpsTurnInput;
  await assert.rejects(
    () => policyOpsTurnDriver.run(foreign, buildCtx(events)),
    /non-policy-ops/,
  );
});
