import test from 'node:test';
import assert from 'node:assert/strict';

import { executePlan, topologicalOrder } from './waveScheduler';
import type {
  RolloutGateRequest,
  StepSessionResolution,
  WaveGateEvent,
  WaveHostEvent,
  WaveHostStartEvent,
  WaveSchedulerDeps,
  WaveStepBoundaryEvent,
  WaveStepEvent,
} from './waveScheduler';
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

/** What `terminal.execute` actually returns — the scheduler grades exit codes. */
function execOutcome(exitCode: number, stdout = ''): ActingOutcome {
  const value = { stdout, stderr: '', exitCode, command: 'c', sessionId: 's' };
  return { output: { type: 'json', value }, isError: false, preview: stdout || `exit ${exitCode}` };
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
        return options.outcomeFor ? options.outcomeFor(call) : execOutcome(0);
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
  assert.match(call.toolCallId, /^planstep-plan-1-s1:[\da-f-]+$/);
  const expected: PlanGrantKey = {
    planId: 'plan-1',
    stepId: 's1',
    // The grant is bound to the machine: approving `uptime` on 10.0.0.1 must
    // not authorise the same command on 10.0.0.2.
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: 'uptime' },
      host: '10.0.0.1',
    }),
  };
  assert.deepEqual(call.plan, expected);
});

test('a fanned-out step issues one host-bound grant per machine', async () => {
  const { runner, recording } = fakeRunner();
  const { deps } = setup(planOf([
    makeStep('s1', {
      hosts: ['h1', 'h2', 'h3'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'uptime' } },
      rollout: { strategy: 'batch', batchSize: 2, onFailure: 'pause' },
    }),
  ]), { runner });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'completed');
  const expected = await Promise.all(['h1', 'h2', 'h3'].map(async host => ({
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: 'uptime' },
      host,
    }),
  })));
  // Batch 0 runs h1+h2 concurrently, batch 1 runs h3.
  assert.deepEqual(recording.calls.map(call => call.plan), [expected[0], expected[1], expected[2]]);
  assert.deepEqual(
    recording.calls.map(call => call.toolCallId.split(':')[0]),
    ['planstep-plan-1-s1-b0h0', 'planstep-plan-1-s1-b0h1', 'planstep-plan-1-s1-b1h0'],
  );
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

test('a stale explicit session cannot override the approved host resolution', async () => {
  const { runner, recording } = fakeRunner();
  const { deps } = setup(planOf([makeStep('s1', {
    invocation: { capabilityId: 'terminal.execute', args: { sessionId: 'old-session', command: 'check' } },
  })]), { runner, resolveSession: async () => ({ sessionId: 'new-session' }) });
  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.equal(recording.calls.length, 0);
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
    outcomeFor: call => (call.plan?.stepId === 's2' ? errOutcome('nginx: command not found') : execOutcome(0)),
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
    outcomeFor: call => (call.plan?.stepId === 's2' ? errOutcome('boom') : execOutcome(0)),
  });
  const stepEvents: WaveStepEvent[] = [];
  const { deps } = setup(planOf([
    makeStep('s1'),
    makeStep('s2', { dependsOn: ['s1'] }),
    makeStep('s3', { dependsOn: ['s2'] }),
  ]), { runner, onStepEvent: event => stepEvents.push(event) });

  await executePlan('plan-1', deps);

  const boundaries = stepEvents.filter(
    (event): event is WaveStepBoundaryEvent => event.type === 'step-start' || event.type === 'step-end',
  );
  assert.deepEqual(
    boundaries.map(event => `${event.type}:${event.stepId}${event.status ? `:${event.status}` : ''}`),
    [
      'step-start:s1',
      'step-end:s1:done',
      'step-start:s2',
      'step-end:s2:failed',
      'step-end:s3:skipped',
    ],
  );
  const start = boundaries[0];
  assert.equal(start.planId, 'plan-1');
  assert.equal(start.title, 'Step s1');
  assert.deepEqual(start.hosts, ['10.0.0.1']);
  assert.equal(start.capabilityId, 'terminal.execute');
  assert.equal(typeof boundaries[1].durationMs, 'number');
  assert.equal(boundaries[3].reason, 'boom');
  assert.equal(boundaries[4].reason, 'Dependency s2 failed.');
  // A skipped dependent never ran — it must not carry the failed step's duration.
  assert.equal(boundaries[4].durationMs, undefined);
  // Every host task reports its own outcome, tagged with its batch.
  const hosts = stepEvents.filter((event): event is WaveHostEvent => event.type === 'host-end');
  assert.deepEqual(hosts.map(event => `${event.stepId}:${event.host}:${event.status}`), [
    's1:10.0.0.1:done',
    's2:10.0.0.1:failed',
  ]);
});

// --- fleet rollout --------------------------------------------------------------------

/** Sessions resolve to the host name so an outcome can be keyed on the host. */
const hostSessions = async (host: string): Promise<StepSessionResolution> => ({ sessionId: host });

function fleetStep(overrides: Partial<PlanStep> = {}): PlanStep {
  return makeStep('s1', {
    hosts: ['h1', 'h2', 'h3', 'h4'],
    invocation: { capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } },
    rollout: { strategy: 'batch', batchSize: 2, onFailure: 'pause' },
    ...overrides,
  });
}

/** Which host a runner call is for, read back off the injected session. */
function hostOf(call: RunnerToolCall): string | undefined {
  return typeof call.args.sessionId === 'string' ? call.args.sessionId : undefined;
}

test('the canary runs alone first and a failing gate holds the fleet back', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (call.args.command === 'curl -sf localhost/health' ? execOutcome(1) : execOutcome(0)),
  });
  const { store, deps } = setup(planOf([
    fleetStep({
      rollout: {
        strategy: 'batch',
        batchSize: 2,
        canaryHosts: ['h1'],
        healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
        onFailure: 'pause',
      },
    }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'paused');
  // The canary and its probe only — the remaining batches were never released.
  assert.deepEqual(recording.calls.map(call => `${call.args.command}@${hostOf(call)}`), [
    'systemctl restart nginx@h1',
    'curl -sf localhost/health@h1',
  ]);
  assert.match(result.summary, /Health gate failed on h1/);
  assert.equal(store.getById('plan-1')?.steps[0].status, 'failed');
  assert.equal(store.getById('plan-1')?.status, 'executing');
});

test('a probe without an exit code cannot release untouched hosts', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => call.args.command === 'probe' ? okOutcome() : execOutcome(0),
  });
  const { deps } = setup(planOf([fleetStep({
    rollout: { strategy: 'batch', batchSize: 1, healthCheck: { kind: 'command', command: 'probe' }, onFailure: 'pause' },
  })]), { runner, resolveSession: hostSessions });
  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.deepEqual(recording.calls.map(hostOf), ['h1', 'h1']);
});

test('a passing gate releases the next batch and the concurrency cap holds', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0), delayMs: 5 });
  const { deps } = setup(planOf([
    fleetStep({
      rollout: { strategy: 'batch', batchSize: 3, onFailure: 'pause', healthCheck: { kind: 'exit-code' } },
    }),
  ]), { runner, resolveSession: hostSessions, maxConcurrency: 2 });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'completed');
  assert.deepEqual(recording.calls.map(hostOf), ['h1', 'h2', 'h3', 'h4']);
  assert.ok(recording.maxConcurrent <= 2, `expected <=2 concurrent, saw ${recording.maxConcurrent}`);
  assert.ok(recording.maxConcurrent > 1, 'a batch must fan out, not serialise');
});

test('a rollout step is graded on exit codes', async () => {
  const { runner } = fakeRunner({ outcomeFor: () => execOutcome(3) });
  const { deps } = setup(planOf([fleetStep()]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'paused');
  assert.match(result.failed[0].reason, /exited with code 3/);
});

test('a plain step pauses on a non-zero exit code', async () => {
  const { runner } = fakeRunner({ outcomeFor: () => execOutcome(3) });
  const { deps } = setup(planOf([
    makeStep('s1', { hosts: ['h1'] }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.match(result.failed[0].reason, /exited with code 3/);
});

test('onFailure=continue records degraded hosts and keeps rolling out', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (hostOf(call) === 'h2' ? execOutcome(1) : execOutcome(0)),
  });
  const { store, deps } = setup(planOf([
    fleetStep({ rollout: { strategy: 'batch', batchSize: 2, onFailure: 'continue' } }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'completed');
  assert.deepEqual(result.degraded, [{ stepId: 's1', host: 'h2', reason: 'Command exited with code 1.' }]);
  assert.equal(result.failed.length, 0);
  assert.equal(recording.calls.length, 4);
  assert.equal(store.getById('plan-1')?.steps[0].status, 'done');
  assert.match(result.summary, /DEGRADED s1\[h2\]/);
});

test('onFailure=rollback halts and hands the touched hosts to the model', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (hostOf(call) === 'h2' ? execOutcome(1) : execOutcome(0)),
  });
  const { store, deps } = setup(planOf([
    fleetStep({ rollout: { strategy: 'batch', batchSize: 2, onFailure: 'rollback' } }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'rollback-required');
  assert.deepEqual(result.rollback, {
    stepId: 's1',
    hosts: ['h1', 'h2'],
    reason: 'Command exited with code 1.',
  });
  assert.equal(store.getById('plan-1')?.status, 'rolling_back');
  // Batch 0 ran, batch 1 never did.
  assert.deepEqual(recording.calls.map(hostOf), ['h1', 'h2']);
  assert.match(result.summary, /already ran on: h1, h2/);
  assert.match(result.summary, /Rollback is a plan YOU propose/);
});

test('an unreachable host fails alone and the rest of the batch still runs', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0) });
  const { deps } = setup(planOf([
    fleetStep({ rollout: { strategy: 'batch', batchSize: 4, onFailure: 'continue' } }),
  ]), {
    runner,
    resolveSession: async host => (host === 'h2'
      ? { error: 'Could not connect to "h2": ECONNREFUSED' }
      : { sessionId: host }),
  });

  const result = await executePlan('plan-1', deps);

  assert.equal(recording.calls.length, 3);
  assert.deepEqual(result.degraded.map(entry => entry.host), ['h2']);
  assert.match(result.degraded[0].reason, /ECONNREFUSED/);
});

test('an ask gate without a user channel fails closed', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0) });
  const { deps } = setup(planOf([
    fleetStep({
      rollout: { strategy: 'batch', batchSize: 2, onFailure: 'pause', healthCheck: { kind: 'ask' } },
    }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'paused');
  assert.equal(recording.calls.length, 2);
});

test('an ask gate the user approves releases the next batch', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0) });
  const asked: RolloutGateRequest[] = [];
  const { deps } = setup(planOf([
    fleetStep({
      rollout: { strategy: 'batch', batchSize: 2, onFailure: 'pause', healthCheck: { kind: 'ask' } },
    }),
  ]), {
    runner,
    resolveSession: hostSessions,
    requestGateApproval: async (request) => {
      asked.push(request);
      return true;
    },
  });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'completed');
  assert.equal(recording.calls.length, 4);
  assert.deepEqual(asked.map(request => request.batch), [0]);
  assert.deepEqual(asked[0].hosts, ['h1', 'h2']);
});

test('gate and host events carry the batch layout', async () => {
  let releaseFirst!: () => void;
  const secondFinished = new Promise<void>(resolve => { releaseFirst = resolve; });
  const { runner } = fakeRunner({ outcomeFor: async call => {
    if (hostOf(call) === 'h1') await secondFinished;
    return execOutcome(0);
  } });
  const stepEvents: WaveStepEvent[] = [];
  const { deps } = setup(planOf([
    fleetStep({
      rollout: { strategy: 'batch', batchSize: 2, onFailure: 'pause', healthCheck: { kind: 'exit-code' } },
    }),
  ]), { runner, resolveSession: hostSessions, onStepEvent: event => {
    stepEvents.push(event);
    if (event.type === 'host-end' && event.host === 'h2') releaseFirst();
  } });

  await executePlan('plan-1', deps);

  const gates = stepEvents.filter((event): event is WaveGateEvent => event.type === 'gate');
  // The last batch is not probed — there is nothing left to release.
  assert.deepEqual(gates.map(event => `${event.batch}:${event.kind}:${event.passed}`), ['0:exit-code:true']);
  const hosts = stepEvents.filter((event): event is WaveHostEvent => event.type === 'host-end');
  assert.equal(hosts[0].host, 'h2');
  assert.deepEqual(hosts.map(event => `${event.host}:b${event.batch}`).sort(), ['h1:b0', 'h2:b0', 'h3:b1', 'h4:b1']);
  const gateIndex = stepEvents.indexOf(gates[0]);
  for (const event of hosts) {
    const start = stepEvents.findIndex(item => item.type === 'host-start' && item.host === event.host);
    const finish = stepEvents.indexOf(event);
    assert.ok(start >= 0 && start < finish);
    assert.ok(event.batch === 0 ? finish < gateIndex : start > gateIndex);
  }
  // Every machine is announced before its outcome, so a card can show it running.
  const starts = stepEvents.filter((event): event is WaveHostStartEvent => event.type === 'host-start');
  assert.deepEqual(starts.map(event => `${event.host}:b${event.batch}`), ['h1:b0', 'h2:b0', 'h3:b1', 'h4:b1']);
});

test('a pause from outside holds the rollout at the next batch boundary', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0), delayMs: 2 });
  let boundaries = 0;
  let release!: () => void;
  const resumed = new Promise<void>(resolve => { release = resolve; });
  const { deps } = setup(planOf([fleetStep()]), {
    runner,
    resolveSession: hostSessions,
    // The first boundary is before batch 0; the second is where a pause bites.
    waitWhilePaused: async () => {
      boundaries += 1;
      if (boundaries === 2) await resumed;
    },
  });

  const pending = executePlan('plan-1', deps);
  await new Promise(resolve => { setTimeout(resolve, 30); });
  assert.equal(boundaries, 2);
  assert.deepEqual(recording.calls.map(hostOf), ['h1', 'h2'], 'batch 1 waits for the resume');

  release();
  const result = await pending;

  assert.equal(result.status, 'completed');
  assert.deepEqual(recording.calls.map(hostOf), ['h1', 'h2', 'h3', 'h4']);
});

test('an abort that lands while the rollout is parked stops it before the next batch', async () => {
  const controller = new AbortController();
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0) });
  let boundaries = 0;
  const { store, deps } = setup(planOf([fleetStep()]), {
    runner,
    resolveSession: hostSessions,
    signal: controller.signal,
    waitWhilePaused: async () => {
      boundaries += 1;
      if (boundaries === 2) controller.abort('The user stopped the rollout.');
    },
  });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'aborted');
  assert.deepEqual(recording.calls.map(hostOf), ['h1', 'h2'], 'the parked batch never ran');
  assert.equal(store.getById('plan-1')?.status, 'aborted');
});

test('the ephemeral sessions are released on every exit path', async () => {
  const released: string[] = [];
  const { runner } = fakeRunner({ outcomeFor: () => errOutcome('boom') });
  const { deps } = setup(planOf([fleetStep()]), {
    runner,
    resolveSession: hostSessions,
    releaseSessions: async () => { released.push('done'); },
  });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'paused');
  assert.deepEqual(released, ['done']);
});

// --- the restore pair -------------------------------------------------------------

const BACKUP = 'cp nginx.conf nginx.conf.bak';
const RESTORE = 'cp nginx.conf.bak nginx.conf';

/** A fleet step that carries the operator's backup/restore pair. */
function restoreStep(overrides: Partial<PlanStep> = {}): PlanStep {
  return fleetStep({
    restore: { backupCommand: BACKUP, restoreCommand: RESTORE },
    ...overrides,
  });
}

test('a missing terminal receipt is not a successful change or a reason to restore', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => call.args.command === BACKUP ? execOutcome(0) : execOutcome(-1),
  });
  const { deps, store } = setup(planOf([restoreStep({ hosts: ['h1'] })]), { runner, resolveSession: hostSessions });
  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.equal(store.get('chat-1')?.steps[0].recovery?.kind, 'unknown');
  assert.deepEqual(recording.calls.map(call => call.args.command), [BACKUP, 'systemctl restart nginx']);
});

test('a lost receipt after dispatch blocks further batches and automatic restore', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => call.args.command === BACKUP ? execOutcome(0) : errOutcome('connection lost'),
  });
  const { deps, store } = setup(planOf([restoreStep({
    rollout: { strategy: 'batch', batchSize: 1, onFailure: 'continue' },
  })]), { runner, resolveSession: hostSessions });
  const result = await executePlan('plan-1', deps);
  assert.equal(result.status, 'paused');
  assert.equal(store.get('chat-1')?.steps[0].recovery?.kind, 'unknown');
  assert.deepEqual(recording.calls.map(call => call.args.command), [BACKUP, 'systemctl restart nginx']);
  assert.match(result.summary, /unknown/i);
});

test('the backup runs before the change on every machine', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => execOutcome(0) });
  const { deps } = setup(planOf([restoreStep()]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'completed');
  const indexOf = (command: string, host: string) => recording.calls.findIndex(
    call => call.args.command === command && hostOf(call) === host,
  );
  for (const host of ['h1', 'h2', 'h3', 'h4']) {
    assert.ok(indexOf(BACKUP, host) >= 0, `${host} was never backed up`);
    assert.ok(
      indexOf(BACKUP, host) < indexOf('systemctl restart nginx', host),
      `${host} was changed before it was backed up`,
    );
  }
});

test('a machine whose change failed is put back and recorded as restored', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (
      call.args.command === 'systemctl restart nginx' && hostOf(call) === 'h2'
        ? execOutcome(1)
        : execOutcome(0)
    ),
  });
  const stepEvents: WaveStepEvent[] = [];
  const { deps } = setup(planOf([restoreStep()]), {
    runner,
    resolveSession: hostSessions,
    onStepEvent: event => stepEvents.push(event),
  });

  const result = await executePlan('plan-1', deps);

  // The machine was put back, so it is never recorded as a plain failure.
  assert.deepEqual(result.restored.map(entry => entry.host), ['h2']);
  assert.equal(result.needsHuman.length, 0);
  const hosts = stepEvents.filter((event): event is WaveHostEvent => event.type === 'host-end');
  assert.equal(hosts.find(event => event.host === 'h2')?.status, 'restored');
  assert.ok(recording.calls.some(call => call.args.command === RESTORE && hostOf(call) === 'h2'));
});

test('a machine whose backup failed is never changed', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (
      call.args.command === BACKUP && hostOf(call) === 'h2' ? execOutcome(1) : execOutcome(0)
    ),
  });
  const { deps } = setup(planOf([restoreStep()]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  // Nothing was changed on that machine, so there was nothing to put back.
  assert.ok(!recording.calls.some(
    call => call.args.command === 'systemctl restart nginx' && hostOf(call) === 'h2',
  ));
  assert.equal(result.restored.length, 0);
  assert.deepEqual(result.failed, [{
    stepId: 's1',
    host: 'h2',
    reason: 'The backup failed: Command exited with code 1.',
  }]);
});

test('a restore that fails leaves the machine marked as needing a human', async () => {
  const { runner } = fakeRunner({
    outcomeFor: call => {
      if (call.args.command === RESTORE) return execOutcome(2);
      if (call.args.command === 'systemctl restart nginx' && hostOf(call) === 'h2') return execOutcome(1);
      return execOutcome(0);
    },
  });
  const { deps } = setup(planOf([restoreStep()]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.restored.length, 0);
  assert.deepEqual(result.needsHuman.map(entry => entry.host), ['h2']);
  assert.match(result.needsHuman[0].reason, /The restore failed: Command exited with code 2/);
  assert.match(result.summary, /NEEDS A HUMAN s1\[h2\]/);
});

test('a refused call is not put back, because nothing ran', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (call.args.command === 'systemctl restart nginx'
      ? {
          output: { type: 'execution-denied', reason: 'Blocked by a DENY permission rule.' },
          isError: true,
          preview: 'Blocked by a DENY permission rule.',
        }
      : execOutcome(0)),
  });
  const { deps } = setup(planOf([restoreStep()]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.restored.length, 0);
  assert.equal(result.needsHuman.length, 0);
  assert.ok(!recording.calls.some(call => call.args.command === RESTORE));
});

test('a rollback policy with a restore pair puts the changed machines back', async () => {
  const { runner } = fakeRunner({
    outcomeFor: call => (
      call.args.command === 'systemctl restart nginx' && hostOf(call) === 'h2'
        ? execOutcome(1)
        : execOutcome(0)
    ),
  });
  const { store, deps } = setup(planOf([
    restoreStep({ rollout: { strategy: 'batch', batchSize: 2, onFailure: 'rollback' } }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'rolled-back');
  assert.equal(store.getById('plan-1')?.status, 'rolled_back');
  // h1 changed and succeeded, so it is put back too — a rollback undoes what
  // the step did, not only what it failed at.
  assert.deepEqual(result.restored.map(entry => entry.host).sort(), ['h1', 'h2']);
  assert.match(result.summary, /rolled back at step s1/);
  assert.match(result.summary, /Nothing is left to propose/);
});

test('a rollback policy without a restore pair still hands the work to the model', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (hostOf(call) === 'h2' ? execOutcome(1) : execOutcome(0)),
  });
  const { store, deps } = setup(planOf([
    fleetStep({ rollout: { strategy: 'batch', batchSize: 2, onFailure: 'rollback' } }),
  ]), { runner, resolveSession: hostSessions });

  const result = await executePlan('plan-1', deps);

  assert.equal(result.status, 'rollback-required');
  assert.equal(store.getById('plan-1')?.status, 'rolling_back');
  assert.equal(result.restored.length, 0);
  assert.ok(!recording.calls.some(call => call.args.command === RESTORE));
  assert.match(result.summary, /Rollback is a plan YOU propose/);
});

test('the restore spends its own grant, not the change\'s', async () => {
  const { runner, recording } = fakeRunner({
    outcomeFor: call => (
      call.args.command === 'systemctl restart nginx' && hostOf(call) === 'h1'
        ? execOutcome(1)
        : execOutcome(0)
    ),
  });
  const { deps } = setup(planOf([restoreStep()]), { runner, resolveSession: hostSessions });

  await executePlan('plan-1', deps);

  const restoreCall = recording.calls.find(
    call => call.args.command === RESTORE && hostOf(call) === 'h1',
  );
  const expected: PlanGrantKey = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: RESTORE },
      host: 'h1',
    }),
  };
  assert.deepEqual(restoreCall?.plan, expected);
});

test('unstructured success without an exit code blocks dependent work on a plain terminal step', async () => {
  const { runner, recording } = fakeRunner({ outcomeFor: () => okOutcome('ok') });
  const { deps, store } = setup(planOf([makeStep('a'), makeStep('b', { dependsOn: ['a'] })]), { runner });
  assert.equal((await executePlan('plan-1', deps)).status, 'paused');
  assert.equal(store.get('chat-1')?.steps[0].recovery?.kind, 'unknown');
  assert.equal(recording.calls.length, 1);
});

test('failure evidence retains useful stderr without exposing credentials', async () => {
  const { runner } = fakeRunner({ outcomeFor: () => ({ isError: false, preview: 'error',
    output: { type: 'json', value: { exitCode: 1, stderr: 'port busy; password=not-for-logs' } } }) });
  const { deps } = setup(planOf([makeStep('a')]), { runner });
  const result = await executePlan('plan-1', deps);
  assert.match(result.summary, /port busy/);
  assert.doesNotMatch(result.summary, /not-for-logs/);
});
