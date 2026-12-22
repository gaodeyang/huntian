import test from 'node:test';
import assert from 'node:assert/strict';

import { createActivityRecorder } from './activityRecorder';
import type { AgentEvent } from '../../types';
import type { ChatMessage } from '../../../types';

function makeStore(assistantMsgId = 'assistant-1') {
  const messages = new Map<string, ChatMessage>();
  messages.set(assistantMsgId, {
    id: assistantMsgId,
    role: 'assistant',
    content: '',
    timestamp: 0,
  });
  return {
    messages,
    updateMessageById: (
      _sessionId: string,
      messageId: string,
      updater: (msg: ChatMessage) => ChatMessage,
    ) => {
      const existing = messages.get(messageId)
        ?? { id: messageId, role: 'assistant' as const, content: '', timestamp: 0 };
      messages.set(messageId, updater(existing));
    },
  };
}

function subagentExposed(overrides: Partial<{
  id: string;
  name: string;
  status: 'running' | 'completed' | 'failed';
  result?: string;
}> = {}): AgentEvent {
  return {
    id: overrides.id ?? 'sub-1',
    type: 'subagent_exposed',
    subagentId: 'sub_1',
    name: overrides.name ?? 'inspector',
    instruction: 'Inspect the log.',
    status: overrides.status ?? 'completed',
    ...(overrides.result ? { result: overrides.result } : {}),
  } as AgentEvent;
}

test('an exposed subagent becomes an activity on the assistant message', () => {
  const store = makeStore();
  const recorder = createActivityRecorder({
    chatSessionId: 'chat-1',
    getAssistantMsgId: () => 'assistant-1',
    updateMessageById: store.updateMessageById,
  });

  recorder.record(subagentExposed({ result: 'All good.' }));

  const activities = store.messages.get('assistant-1')?.agentActivities ?? [];
  assert.equal(activities.length, 1);
  assert.equal(activities[0]?.type, 'subagent');
  assert.equal(activities[0]?.type === 'subagent' ? activities[0].name : '', 'inspector');
  assert.equal(activities[0]?.type === 'subagent' ? activities[0].status : '', 'completed');
  assert.equal(activities[0]?.type === 'subagent' ? activities[0].result : '', 'All good.');
});

test('the same subagent updates in place instead of piling up', () => {
  const store = makeStore();
  const recorder = createActivityRecorder({
    chatSessionId: 'chat-1',
    getAssistantMsgId: () => 'assistant-1',
    updateMessageById: store.updateMessageById,
  });

  recorder.record(subagentExposed({ status: 'running' }));
  recorder.record(subagentExposed({ status: 'completed', result: 'All good.' }));

  const activities = store.messages.get('assistant-1')?.agentActivities ?? [];
  assert.equal(activities.length, 1);
  assert.equal(activities[0]?.type === 'subagent' ? activities[0].status : '', 'completed');
});

test('events without a user-visible shape leave the message alone', () => {
  const store = makeStore();
  const recorder = createActivityRecorder({
    chatSessionId: 'chat-1',
    getAssistantMsgId: () => 'assistant-1',
    updateMessageById: store.updateMessageById,
  });

  recorder.record({
    id: 'delta-1',
    type: 'model_delta',
    text: 'hello',
  } as AgentEvent);

  assert.equal(store.messages.get('assistant-1')?.agentActivities, undefined);
});

test('activities already on the message survive a new one', () => {
  const store = makeStore();
  store.messages.set('assistant-1', {
    ...store.messages.get('assistant-1')!,
    agentActivities: [{
      id: 'plan-1',
      type: 'plan_update',
      status: 'running',
      items: [{ text: 'step one', completed: false }],
    }],
  });
  const recorder = createActivityRecorder({
    chatSessionId: 'chat-1',
    getAssistantMsgId: () => 'assistant-1',
    updateMessageById: store.updateMessageById,
  });

  recorder.record(subagentExposed());

  const activities = store.messages.get('assistant-1')?.agentActivities ?? [];
  assert.deepEqual(activities.map(activity => activity.id), ['plan-1', 'sub-1']);
});

test('the activity follows the assistant message a retry starts', () => {
  const store = makeStore();
  let currentMsgId = 'assistant-1';
  const recorder = createActivityRecorder({
    chatSessionId: 'chat-1',
    getAssistantMsgId: () => currentMsgId,
    updateMessageById: store.updateMessageById,
  });

  currentMsgId = 'assistant-2';
  store.messages.set('assistant-2', {
    id: 'assistant-2',
    role: 'assistant',
    content: '',
    timestamp: 0,
  });
  recorder.record(subagentExposed());

  assert.equal(store.messages.get('assistant-1')?.agentActivities, undefined);
  assert.equal((store.messages.get('assistant-2')?.agentActivities ?? []).length, 1);
});

test('a failed snapshot replaces all running snapshots for the same plan', () => {
  const store = makeStore();
  const recorder = createActivityRecorder({ chatSessionId: 'chat-1', getAssistantMsgId: () => 'assistant-1',
    updateMessageById: store.updateMessageById });
  for (const status of ['running', 'failed']) {
    recorder.record({ type: 'plan_update', planId: 'p', id: status, status, items: [] } as AgentEvent);
  }
  assert.deepEqual(store.messages.get('assistant-1')?.agentActivities?.map(a => a.status), ['failed']);
});
