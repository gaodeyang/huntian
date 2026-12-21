import test from 'node:test';
import assert from 'node:assert/strict';
import { getAgentWaitingState } from './agentWaitingState';
import type { InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';

const question: InteractionRequest = {
  interactionId: 'ask-1', chatSessionId: 'one', kind: 'select',
  source: 'huntian', backend: 'policy-ops', title: 'Choose', persistence: 'turn',
};
const approval = {
  toolCallId: 'call-1', toolName: 'terminal_execute', args: { command: 'echo example' }, chatSessionId: 'one',
};
const confirm: InteractionRequest = {
  ...question, interactionId: approval.toolCallId, kind: 'confirm', metadata: { approval },
};

test('only the current Huntian chat can show a native waiting state', () => {
  const requests: InteractionRequest[] = [
    { ...question, source: 'fleet-panel' },
    { ...question, source: 'codebuddy' },
    { ...question, source: 'codex-app-server' },
    { ...question, backend: 'external-sdk' },
    { ...confirm, source: 'mcp' },
    { ...question, chatSessionId: 'two' },
  ];
  assert.equal(getAgentWaitingState('one', requests), null);
  assert.equal(getAgentWaitingState(null, [confirm]), null);
  assert.equal(getAgentWaitingState('two', [confirm]), null);
  assert.equal(getAgentWaitingState('one', []), null);
});

test('show the first actionable request and count the others without mixing session data', () => {
  const pending = [confirm, question, { ...question, interactionId: 'ask-2', chatSessionId: 'two' }];
  const state = getAgentWaitingState('one', pending.values());
  assert.equal(state?.kind, 'approval');
  assert.deepEqual(state?.requests, [confirm, question]);
  assert.equal(state?.approvals.get('call-1'), approval);
  assert.equal(getAgentWaitingState('one', pending.slice(1))?.kind, 'input');
  assert.equal(getAgentWaitingState('one', [{ ...question, kind: 'plan-approval' }])?.kind, 'approval');
  for (const kind of ['form', 'select', 'multiselect'] as const) {
    assert.equal(getAgentWaitingState('one', [{ ...question, kind }])?.kind, 'input');
  }
});

test('do not present malformed or mismatched approval envelopes as actionable', () => {
  assert.equal(getAgentWaitingState('one', [
    { ...confirm, metadata: undefined },
    { ...confirm, metadata: { approval: { ...approval, chatSessionId: 'two' } } },
    { ...confirm, metadata: { approval: { ...approval, toolCallId: 'another-call' } } },
  ]), null);
});
