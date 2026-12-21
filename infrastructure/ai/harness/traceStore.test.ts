import assert from 'node:assert/strict';
import test from 'node:test';
import { TraceStore } from './traceStore';
import type { AgentEvent } from './types';

const base = { backend: 'policy-ops', id: 'event', sessionId: 'chat', turnId: 'turn', timestamp: 1 } as const;
const tool = { ...base, type: 'tool_execution', toolName: 'terminal_execute', toolCallId: 'a', phase: 'start' } as const;

test('live phases survive trace eviction, session switches and overlapping host calls', () => {
  const store = new TraceStore(2);
  let changes = 0;
  const off = store.subscribePhase('chat', () => changes++);
  const phase = () => store.getPhase('chat')?.kind;
  store.append({ ...base, type: 'turn_start' });
  store.append({ ...base, type: 'model_call_start', modelId: 'm', callId: 'c' });
  assert.equal(phase(), 'model');
  store.append({ ...base, type: 'reasoning_delta', text: 'reason' });
  assert.equal(phase(), 'thinking');
  store.append({ ...base, type: 'model_delta', text: 'first' });
  const before = changes;
  store.append({ ...base, type: 'model_delta', text: 'second' });
  store.append({ ...base, type: 'tool_call', toolCallId: 'a', toolName: 'terminal_execute', args: {} });
  assert.equal(changes, before);
  assert.equal(phase(), 'streaming');
  store.append({ ...tool, timestamp: 75000, hostId: 'h1' });
  store.append({ ...tool, toolCallId: 'b', timestamp: 76000, hostId: 'h2' });
  store.append({ ...tool, phase: 'end' });
  assert.equal(phase(), 'executing');
  assert.equal(store.getPhase('chat')?.startedAt, 76000);
  assert.equal(store.getPhase('chat')?.hostId, 'h2');
  assert.equal(store.getPhase('other'), undefined);
  store.append({ ...base, type: 'turn_stopping' });
  store.append({ ...tool, toolCallId: 'b', phase: 'end' });
  assert.equal(phase(), 'stopping');
  store.append({ ...base, type: 'turn_end', reason: 'aborted' });
  assert.equal(phase(), undefined);
  off();
  const after = changes;
  store.append({ ...base, type: 'turn_start', turnId: 'next' });
  store.append({ ...base, type: 'turn_end', reason: 'aborted' });
  assert.equal(phase(), 'preparing');
  assert.equal(changes, after);
  store.clear('chat');
  assert.equal(phase(), undefined);
});

test('no stale live state from external SDK, late tool events or a finished turn', () => {
  const store = new TraceStore();
  for (const event of [tool, { ...base, type: 'turn_start', backend: 'external-sdk' }, tool] as AgentEvent[]) {
    store.append(event);
    assert.equal(store.getPhase('chat'), undefined);
  }
});
