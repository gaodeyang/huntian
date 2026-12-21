import assert from 'node:assert/strict';
import test from 'node:test';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { I18nProvider } from '../../application/i18n/I18nProvider';
import {
  getPendingInteractionStartedAt,
  hasPendingInteraction,
  registerExternalInteraction,
  type InteractionRequest,
} from '../../infrastructure/ai/shared/interaction/gate';
import { globalTraceStore } from '../../infrastructure/ai/harness/traceStore';
import { TooltipProvider } from '../ui/tooltip';
import { AgentWaitingBanner } from './AgentWaitingBanner';
import { AI_PANEL_DIAGNOSTIC_HIDE_KEY } from './aiPanelDiagnostics';
import ChatMessageList from './ChatMessageList';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const request: InteractionRequest = {
  interactionId: 'approval-a', toolCallId: 'approval-a', chatSessionId: 'chat-a',
  source: 'huntian', backend: 'policy-ops', kind: 'confirm', title: 'Review', persistence: 'turn',
  metadata: { approval: {
    toolCallId: 'approval-a', toolName: 'terminal_execute', chatSessionId: 'chat-a',
    args: { command: 'echo example' }, allowSession: false,
  } },
};

function renderChat(id: string | null) {
  return renderToStaticMarkup(
    <I18nProvider locale="en">
      <TooltipProvider>
        <ChatMessageList activeSessionId={id} isStreaming messages={[{
          id: 'assistant', role: 'assistant', timestamp: 1, content: '', executionStatus: 'running',
          toolCalls: [{ id: 'approval-a', name: 'terminal_execute', arguments: { command: 'echo example' } }],
        }]} />
      </TooltipProvider>
    </I18nProvider>,
  );
}

test('one pending approval remains visible with tool history hidden; switching chats does not leak it', context => {
  const dispose = registerExternalInteraction(request, () => assert.fail('rendering must not reply'));
  try {
    const normal = renderChat('chat-a');
    assert.equal(normal.match(/data-approval="once"/g)?.length, 1);
    assert.match(normal, /Waiting for your approval/);
    assert.match(normal, /Not executed yet/);
    assert.doesNotMatch(normal, /animate-bounce/);
    const original = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
    context.after(() => {
      if (original) Object.defineProperty(globalThis, 'localStorage', original);
      else Reflect.deleteProperty(globalThis, 'localStorage');
    });
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      value: { getItem: (key: string) => key === AI_PANEL_DIAGNOSTIC_HIDE_KEY ? 'toolcalls' : null },
    });
    const hidden = renderChat('chat-a');
    assert.equal(hidden.match(/data-approval="once"/g)?.length, 1);
    assert.match(hidden, /data-approval="reject"/);
    assert.doesNotMatch(hidden, />Always</);
    for (const other of ['chat-b', null]) {
      assert.doesNotMatch(renderChat(other), /Waiting for your approval|data-approval="once"/);
    }
  } finally {
    dispose();
  }
  assert.doesNotMatch(renderChat('chat-a'), /Waiting for your approval/);
});

test('a live model wait is scoped to its chat and yields to a real approval', () => {
  const base = { id: 'start', backend: 'policy-ops', sessionId: 'chat-a', turnId: 'turn', timestamp: Date.now() } as const;
  globalTraceStore.append({ ...base, type: 'turn_start' });
  globalTraceStore.append({ ...base, type: 'model_call_start', callId: 'm', modelId: 'test' });
  const dispose = registerExternalInteraction(request, () => assert.fail('rendering must not reply'));
  try {
    assert.doesNotMatch(renderChat('chat-a'), /Waiting for model response/);
    dispose();
    assert.match(renderChat('chat-a'), /Waiting for model response/);
    assert.doesNotMatch(renderChat('chat-b'), /Waiting for model response/);
    globalTraceStore.append({ ...base, type: 'turn_end', reason: 'aborted' });
    assert.doesNotMatch(renderChat('chat-a'), /Waiting for model response/);
  } finally {
    dispose();
    globalTraceStore.clear('chat-a');
  }
});

test('a question without a message is still actionable only in its original chat', () => {
  const dispose = registerExternalInteraction({
    interactionId: 'question', chatSessionId: 'chat-a', kind: 'select', source: 'huntian',
    title: 'Choose the environment', options: [{ value: 'test', label: 'Test' }], persistence: 'session',
  }, () => assert.fail('rendering must not reply'));
  try {
    const markup = renderToStaticMarkup(
      <I18nProvider locale="en">
        <TooltipProvider><ChatMessageList activeSessionId="chat-a" messages={[]} /></TooltipProvider>
      </I18nProvider>,
    );
    assert.match(markup, /Waiting for your reply/);
    assert.match(markup, /Choose the environment/);
    assert.doesNotMatch(renderChat('chat-b'), /Choose the environment/);
  } finally {
    dispose();
  }
});

test('locating a request leaves the gate and its original wait time untouched', async () => {
  const dispose = registerExternalInteraction(request, () => assert.fail('locating must not approve'));
  let renderer: ReactTestRenderer | undefined;
  const start = getPendingInteractionStartedAt(request.interactionId);
  let jumps = 0;
  try {
    await act(async () => {
      renderer = create(
        <I18nProvider locale="zh-CN">
          <AgentWaitingBanner kind="approval" count={2} startedAt={start} onLocate={() => jumps++} />
        </I18nProvider>,
      );
    });
    const root = renderer!.root;
    assert.match(root.findByProps({ role: 'status' }).children.join(''), /等待你的批准.*2/);
    assert.equal(root.findAllByType('time').length, 1);
    await act(async () => { root.findByType('button').props.onClick(); });
    assert.equal(jumps, 1);
    assert.ok(hasPendingInteraction(request.interactionId));
    assert.equal(getPendingInteractionStartedAt(request.interactionId), start);
  } finally {
    await act(async () => { renderer?.unmount(); });
    dispose();
  }
});
