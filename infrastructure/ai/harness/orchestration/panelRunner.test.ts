import test from 'node:test';
import assert from 'node:assert/strict';

import { createPanelPlanRunner } from './panelRunner';
import { invocationHash, sharedPlanGrantStore, type PlanStepInvocation } from '../policy/planStore';
import type { HuntianBridge } from '../../agentBridge';

function fakeBridge(executions: Array<{ sessionId: string; command: string }>): HuntianBridge {
  return {
    aiExec: async (sessionId: string, command: string) => {
      executions.push({ sessionId, command });
      return { ok: true, stdout: 'ok', stderr: '', exitCode: 0 };
    },
  } as unknown as HuntianBridge;
}

const SESSION = {
  sessionId: 'fleet-1',
  hostId: 'web-01',
  hostname: '10.0.0.10',
  label: 'web-01',
  connected: true,
};

const INVOCATION: PlanStepInvocation = {
  capabilityId: 'terminal.execute',
  args: { command: 'systemctl restart nginx' },
  host: 'web-01',
};

async function grantFor(invocation: PlanStepInvocation, stepId = 's1'): Promise<{
  planId: string; stepId: string; invocationHash: string;
}> {
  const key = { planId: 'plan-1', stepId, invocationHash: await invocationHash(invocation) };
  sharedPlanGrantStore.add(key);
  return key;
}

function runnerWith(executions: Array<{ sessionId: string; command: string }>) {
  return createPanelPlanRunner({
    bridge: fakeBridge(executions),
    chatSessionId: 'fleet-panel-plan-1',
    turnId: 'turn-1',
    sessions: () => [SESSION],
    signal: new AbortController().signal,
  });
}

// --- the tool surface -----------------------------------------------------------------

test('the panel runs catalog capabilities and nothing that exists to talk to a model', async () => {
  const runner = await runnerWith([]);

  assert.ok(runner.lookupToolEntry('terminal_execute'));
  // The harness meta tools belong to a turn: a plan the operator composed has
  // no use for the tools that negotiate with a model.
  assert.equal(runner.lookupToolEntry('plan_propose'), undefined);
  assert.equal(runner.lookupToolEntry('ask_user'), undefined);
  assert.equal(runner.lookupToolEntry('todo_write'), undefined);
});

test('a frozen capability id resolves to its catalog tool', async () => {
  const runner = await runnerWith([]);

  assert.equal(runner.toolNameForCapability('terminal.execute'), 'terminal_execute');
  assert.equal(runner.toolNameForCapability('nope.nope'), undefined);
});

// --- the authority is the card, not the panel --------------------------------------------

test('a call the operator approved runs', async () => {
  const executions: Array<{ sessionId: string; command: string }> = [];
  const runner = await runnerWith(executions);
  const key = await grantFor(INVOCATION);

  const outcome = await runner.runToolCall({
    toolCallId: 'call-1',
    toolName: 'terminal_execute',
    args: { sessionId: 'fleet-1', command: 'systemctl restart nginx' },
    plan: key,
  }, [], 0);

  assert.equal(outcome.isError, false);
  assert.deepEqual(executions, [{ sessionId: 'fleet-1', command: 'systemctl restart nginx' }]);
});

test('a call no approval covers does not run', async () => {
  const executions: Array<{ sessionId: string; command: string }> = [];
  const runner = await runnerWith(executions);

  const outcome = await runner.runToolCall({
    toolCallId: 'call-1',
    toolName: 'terminal_execute',
    args: { sessionId: 'fleet-1', command: 'rm -rf /' },
  }, [], 0);

  assert.equal(outcome.isError, true);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.deepEqual(executions, []);
});

test('an approved step never runs twice — the grant is one-shot', async () => {
  const executions: Array<{ sessionId: string; command: string }> = [];
  const runner = await runnerWith(executions);
  const key = await grantFor(INVOCATION);

  const first = await runner.runToolCall({
    toolCallId: 'call-1',
    toolName: 'terminal_execute',
    args: { sessionId: 'fleet-1', command: 'systemctl restart nginx' },
    plan: key,
  }, [], 0);
  const second = await runner.runToolCall({
    toolCallId: 'call-2',
    toolName: 'terminal_execute',
    args: { sessionId: 'fleet-1', command: 'systemctl restart nginx' },
    plan: key,
  }, [], 0);

  assert.equal(first.isError, false);
  assert.equal(second.isError, true);
  assert.equal(second.output.type, 'execution-denied');
  assert.equal(executions.length, 1);
});

test('a machine outside the rollout\'s scope is refused before it runs', async () => {
  const executions: Array<{ sessionId: string; command: string }> = [];
  const runner = await runnerWith(executions);
  const key = await grantFor(INVOCATION);

  const outcome = await runner.runToolCall({
    toolCallId: 'call-1',
    toolName: 'terminal_execute',
    args: { sessionId: 'someone-elses-tab', command: 'systemctl restart nginx' },
    plan: key,
  }, [], 0);

  assert.equal(outcome.isError, true);
  assert.match(outcome.preview, /not in the current scope/);
  assert.deepEqual(executions, []);
});
