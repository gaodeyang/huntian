import test from 'node:test';
import assert from 'node:assert/strict';

import { executePlan, topologicalOrder } from './waveScheduler';
import type { StepSessionResolution, WaveSchedulerDeps, WaveStepEvent } from './waveScheduler';
import { OpsPlanStore, invocationHash, type OpsPlan, type PlanStep } from '../policy/planStore';
import type { AgentEvent } from '../types';
import type { ActingOutcome } from '../middleware/types';
import type { PlanGrantKey } from '../policy/permissionEngine';
import type { RunnerToolCall, ToolRunner } from '../turnDrivers/policyOps/toolExecutor';

function makeStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    hosts: ['10.0.0.1'],
    status: 'approved',
    dependsOn: [],
    invocation: { capabilityId: 'terminal.execute', args: { command: `echo ${id}` } },
    ...overrides,
  };
}

function okOutcome(value = 'ok'): ActingOutcome {
  return { output: { type: 'text', value }, isError: false, preview: value };
}

function errOutcome(preview: string): ActingOutcome {
  return { output: { type: 'error-text', value: preview }, isError: true, preview };
}

interface FakeRunnerRecording {
  calls: RunnerToolCall[];
  maxConcurrent: number;
}

function fakeRunner(options: {
  outcomeFor?: (call: RunnerToolCall) => ActingOutcome | Promise<ActingOutcome>;
  delayMs?: number;
} = {}): { runner: ToolRunner; recording: FakeRunnerRecording } {
  const recording: FakeRunnerRecording = { calls: [], maxConcurrent: 0 };
  let concurrent = 0;
  const runner: ToolRunner = {
    lookupToolEntry: () => ({ execute: async () => 'ok' }),
    executeToolCall: async () => okOutcome(),
    toolNameForCapability: capabilityId => (capabilityId === 'terminal.execute' ? 'terminal_execute' : undefined),
    runToolCall: async (call) => {
      recording.calls.push(call);
      concurrent += 1;
      recording.maxConcurrent = Math.max(recording.maxConcurrent, concurrent);
      try {
        if (options.delayMs) await new Promise(resolve => { setTimeout(resolve, options.delayMs); });
        return options.outcomeFor ? options.outcomeFor(call) : okOutcome();
      } finally {
        concurrent -= 1;
      }
    },
  };
  return { runner, recording };
}

function setup(plan: OpsPlan, overrides: Partial<WaveSchedulerDeps> = {}) {
  const store = new OpsPlanStore();
  store.set(plan);
  const events: AgentEvent[] = [];
  const { runner } = fakeRunner();
  const deps: WaveSchedulerDeps = {
    runner,
    stepMessages: [],
    emit: event => events.push(event),
    chatSessionId: plan.chatSessionId,
    turnId: 'turn-1',
    permissionMode: 'confirm',
    signal: new AbortController().signal,
    planStore: store,
    ...overrides,
  };
  return { store, events, deps };
}

function planOf(steps: PlanStep[], overrides: Partial<OpsPlan> = {}): OpsPlan {
  return {
    id: 'plan-1',
    chatSessionId: 'chat-1',
    goal: 'Rolling restart',
    steps,
    status: 'approved',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

// --- ordering ------------------------------------------------------------------

test('topologicalOrder puts dependencies first and ignores non-approved steps', () => {
  const ordered = topologicalOrder([
    makeStep('s3', { dependsOn: ['s2'] }),
    makeStep('s2', { dependsOn: ['s1'] }),
    makeStep('s1'),
    makeStep('s4', { status: 'rejected' }),
  ]);
  assert.deepEqual(ordered.map(step => step.id), ['s1', 's2', 's3']);
});

test('steps execute in dependency order, strictly sequentially', async () => {
  const { runner, recording } = fakeRunner({ delayMs: 5 });
  const { store, deps } = setup(planOf([
    makeStep('s3', { dependsOn: ['s1', 's2'] }),
    makeStep('s2', { dependsOn: ['s1'] }),
    makeStep('s1'),
  ]), { runner });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.done, ['s1', 's2', 's3']);
  assert.deepEqual(recording.calls.map(call => call.plan?.stepId), ['s1', 's2', 's3']);
  // Same-host SSH writes must stay ordered — never concurrent.
  assert.equal(recording.maxConcurrent, 1);
  assert.equal(store.getById('plan-1')?.status, 'completed');
  assert.ok(store.getById('plan-1')?.steps.every(step => step.status === 'done'));
});

// --- plan grants ----------------------------------------------------------------

test('each replay carries the one-shot grant key hashed from the frozen invocation', async () => {
  const { runner, recording } = fakeRunner();
  const { deps } = setup(planOf([
    makeStep('s1', { invocation: { capabilityId: 'terminal.execute', args: { command: 'uptime' } } }),
  ]), { runner });

  await executePlan('plan-1', deps);

  const call = recording.calls[0];
  assert.equal(call.toolName, 'terminal_execute');
  assert.equal(call.toolCallId, 'planstep-plan-1-s1');
  const expected: PlanGrantKey = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({ capabilityId: 'terminal.execute', args: { command: 'uptime' } }),
  };
  assert.deepEqual(call.plan, expected);
});

// --- session acquisition ----------------------------------------------------------

test('the resolved session is injected into the invocation args', async () => {
  const { runner, recording } = fakeRunner();
  const { deps } = setup(planOf([makeStep('s1')]), {
    runner,
    resolveSession: async (host) => ({ sessionId: `sess-${host}` } satisfies StepSessionResolution),
  });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'completed');
  assert.deepEqual(recording.calls[0].args, { command: 'echo s1', sessionId: 'sess-10.0.0.1' });
});

test('session acquisition failure is a step failure, never a plan abort', async () => {
  const { runner } = fakeRunner();
  const { store, deps } = setup(planOf([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]), {
    runner,
    resolveSession: async () => ({ error: 'host unreachable' }),
  });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.match(result.failed[0].reason, /Session acquisition failed for 10\.0\.0\.1: host unreachable/);
  const plan = store.getById('plan-1');
  // The plan pauses — it stays `executing` for the repair cycle.
  assert.equal(plan?.status, 'executing');
  assert.equal(plan?.steps[0].status, 'failed');
  assert.equal(plan?.steps[1].status, 'skipped');
});

// --- failure cascade ----------------------------------------------------------------

test('a failed step cascades skipped to dependents and pauses the plan', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (call.plan?.stepId === 's2' ? errOutcome('nginx: command not found') : okOutcome()),
  });
  const { store, deps } = setup(planOf([
    makeStep('s1'),
    makeStep('s2', { dependsOn: ['s1'] }),
    makeStep('s3', { dependsOn: ['s2'] }),
    makeStep('s4'),
  ]), { runner });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'paused');
  assert.deepEqual(result.done, ['s1']);
  assert.deepEqual(result.failed, [{ stepId: 's2', reason: 'nginx: command not found' }]);
  assert.deepEqual(result.skipped, ['s3']);
  // Execution stops at the failure — the independent s4 never runs.
  assert.deepEqual(recording.calls.map(call => call.plan?.stepId), ['s1', 's2']);
  assert.match(result.summary, /paused after a step failure/);
  assert.match(result.summary, /FAILED s2: nginx: command not found/);
  assert.match(result.summary, /skipped: s3/);

  const plan = store.getById('plan-1');
  assert.equal(plan?.status, 'executing');
  const byId = new Map(plan!.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s2')?.statusReason, 'nginx: command not found');
  assert.equal(byId.get('s3')?.statusReason, 'Dependency s2 failed.');
  assert.equal(byId.get('s4')?.status, 'approved');
});

test('a denied execution uses the denial reason as the failure reason', async () => {
  const { runner } = fakeRunner({
    outcomeFor: () => ({
      output: { type: 'execution-denied', reason: 'Blocked by a DENY permission rule.' },
      isError: true,
      preview: 'Blocked by a DENY permission rule.',
    }),
  });
  const { store, deps } = setup(planOf([makeStep('s1')]), { runner });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.equal(result.failed[0].reason, 'Blocked by a DENY permission rule.');
  assert.equal(store.getById('plan-1')?.steps[0].statusReason, 'Blocked by a DENY permission rule.');
});

test('a step without a frozen invocation fails instead of executing', async () => {
  const { runner, recording } = fakeRunner();
  const { deps } = setup(planOf([makeStep('s1', { invocation: undefined })]), { runner });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.equal(result.failed[0].reason, 'Step has no frozen invocation.');
  assert.equal(recording.calls.length, 0);
});

test('an unknown capability fails the step', async () => {
  const { runner } = fakeRunner();
  const { deps } = setup(planOf([
    makeStep('s1', { invocation: { capabilityId: 'vault.secret', args: {} } }),
  ]), { runner });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.match(result.failed[0].reason, /No equipped tool provides capability vault\.secret/);
});

// --- guards ------------------------------------------------------------------------

test('a plan that is not approved never executes', async () => {
  const { runner, recording } = fakeRunner();
  const { deps } = setup(planOf([makeStep('s1')], { status: 'awaiting_approval' }), { runner });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'not-executable');
  assert.equal(recording.calls.length, 0);
});

test('a missing plan is reported, not thrown', async () => {
  const { runner } = fakeRunner();
  const { deps } = setup(planOf([makeStep('s1')]), { runner });
  const result = await executePlan('plan-missing', deps);
  assert.equal(result.status, 'not-executable');
});

// --- abort ----------------------------------------------------------------------------

test('aborting mid-execution fails the running step and aborts the plan', async () => {
  const controller = new AbortController();
  const { runner } = fakeRunner({
    outcomeFor: () => {
      controller.abort();
      return errOutcome('Tool call cancelled.');
    },
  });
  const { store, deps } = setup(planOf([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]), {
    runner,
    signal: controller.signal,
  });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'aborted');
  assert.equal(result.failed[0].reason, 'interrupted');
  assert.equal(store.getById('plan-1')?.status, 'aborted');
  assert.match(result.summary, /aborted after 0 step/);
});

test('an already-aborted signal never starts execution', async () => {
  const controller = new AbortController();
  controller.abort();
  const { runner, recording } = fakeRunner();
  const { store, deps } = setup(planOf([makeStep('s1')]), { runner, signal: controller.signal });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'aborted');
  assert.equal(recording.calls.length, 0);
  assert.equal(store.getById('plan-1')?.status, 'aborted');
  // The step was never touched.
  assert.equal(store.getById('plan-1')?.steps[0].status, 'approved');
});

// --- events ------------------------------------------------------------------------------

test('plan_update events carry per-step identity and status', async () => {
  const { runner } = fakeRunner();
  const { events, deps } = setup(planOf([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]), { runner });

  await executePlan('plan-1', deps);

  const updates = events.filter(event => event.type === 'plan_update');
  // running + completed per step.
  assert.equal(updates.length, 4);
  const first = updates[0] as { itemId: string; status: string; items: Array<{ id: string; status: string; dependsOn?: string[] }> };
  assert.equal(first.itemId, 'plan_plan-1_s1');
  assert.equal(first.status, 'running');
  assert.deepEqual(first.items.map(item => [item.id, item.status]), [['s1', 'running'], ['s2', 'approved']]);
  const last = updates[updates.length - 1] as typeof first;
  assert.equal(last.status, 'completed');
  assert.deepEqual(last.items.map(item => [item.id, item.status, item.dependsOn]), [
    ['s1', 'done', undefined],
    ['s2', 'done', ['s1']],
  ]);
});

// --- audit step-event sink -----------------------------------------------------------

test('onStepEvent observes start/end boundaries and the failure cascade', async () => {
  const { runner } = fakeRunner({
    outcomeFor: call => (call.plan?.stepId === 's2' ? errOutcome('boom') : okOutcome()),
  });
  const stepEvents: WaveStepEvent[] = [];
  const { deps } = setup(planOf([
    makeStep('s1'),
    makeStep('s2', { dependsOn: ['s1'] }),
    makeStep('s3', { dependsOn: ['s2'] }),
  ]), { runner, onStepEvent: event => stepEvents.push(event) });

  await executePlan('plan-1', deps);

  assert.deepEqual(
    stepEvents.map(event => `${event.type}:${event.stepId}${event.status ? `:${event.status}` : ''}`),
    [
      'step-start:s1',
      'step-end:s1:done',
      'step-start:s2',
      'step-end:s2:failed',
      'step-end:s3:skipped',
    ],
  );
  const start = stepEvents[0];
  assert.equal(start.planId, 'plan-1');
  assert.equal(start.title, 'Step s1');
  assert.deepEqual(start.hosts, ['10.0.0.1']);
  assert.equal(start.capabilityId, 'terminal.execute');
  assert.equal(typeof stepEvents[1].durationMs, 'number');
  assert.equal(stepEvents[3].reason, 'boom');
  assert.equal(stepEvents[4].reason, 'Dependency s2 failed.');
  // A skipped dependent never ran — it must not carry the failed step's duration.
  assert.equal(stepEvents[4].durationMs, undefined);
});
