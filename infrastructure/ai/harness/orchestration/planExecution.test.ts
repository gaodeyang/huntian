import test from 'node:test';
import assert from 'node:assert/strict';

import {
  beginFleetRollout,
  endFleetRollout,
  feedFleetRollout,
  hostStatusOf,
  phaseFor,
  executeFleetPlan,
} from './planExecution';
import { FleetRolloutRegistry } from '../fleet/rolloutRegistry';
import { OpsPlanStore, type OpsPlan, type PlanStep } from '../policy/planStore';
import type { AuditInput, AuditSink } from '../policy/auditLog';
import type { ActingOutcome } from '../middleware/types';
import type { ToolRunner } from '../turnDrivers/policyOps/toolExecutor';
import type { WaveStepEvent } from './waveScheduler';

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

function okOutcome(): ActingOutcome {
  return { output: { type: 'json', value: { exitCode: 0 } }, isError: false, preview: 'ok' };
}

function fakeRunner(): ToolRunner {
  return {
    lookupToolEntry: () => ({ execute: async () => 'ok' }),
    executeToolCall: async () => okOutcome(),
    toolNameForCapability: capabilityId => (capabilityId === 'terminal.execute' ? 'terminal_execute' : undefined),
    runToolCall: async () => okOutcome(),
  };
}

function recordingAudit(): { sink: AuditSink; records: AuditInput[] } {
  const records: AuditInput[] = [];
  return { sink: { record: (_chatSessionId, input) => { records.push(input); } }, records };
}

// --- the run record ----------------------------------------------------------------

test('a plan that names a host opens a run record, one entry per host task', () => {
  const registry = new FleetRolloutRegistry();
  const plan = planOf([
    makeStep('s1', { hosts: ['10.0.0.1', '10.0.0.2'] }),
    makeStep('s2', { hosts: ['10.0.0.3'] }),
  ]);

  const rollout = beginFleetRollout(plan, 'chat-1', registry);

  assert.ok(rollout);
  const snapshot = registry.snapshot(rollout!.runId);
  assert.equal(snapshot?.hosts.length, 3);
  // The same machine in two steps keeps two records, so the card can tell the
  // steps apart.
  const same = planOf([
    makeStep('s1', { hosts: ['10.0.0.1'] }),
    makeStep('s2', { hosts: ['10.0.0.1'] }),
  ]);
  const twice = beginFleetRollout(same, 'chat-1', registry);
  assert.equal(registry.snapshot(twice!.runId)?.hosts.length, 2);
});

test('a plan that names no host has no fleet story', () => {
  const registry = new FleetRolloutRegistry();
  const plan = planOf([makeStep('s1', { hosts: [] })]);

  assert.equal(beginFleetRollout(plan, 'chat-1', registry), undefined);
});

test('the group the release names reaches the run record', () => {
  const registry = new FleetRolloutRegistry();
  const plan = planOf([makeStep('s1', { group: 'prod/web' })]);

  const rollout = beginFleetRollout(plan, 'chat-1', registry);

  assert.equal(registry.snapshot(rollout!.runId)?.groupPath, 'prod/web');
});

// --- the outcome mapping ------------------------------------------------------------

test('a machine that was put back is recorded as restored, not failed', () => {
  assert.equal(hostStatusOf('done'), 'succeeded');
  assert.equal(hostStatusOf('failed'), 'failed');
  assert.equal(hostStatusOf('restored'), 'restored');
  assert.equal(hostStatusOf('restore-failed'), 'restore-failed');
});

// --- the event mirror ----------------------------------------------------------------

test('per-host and gate events reach the run record', () => {
  const registry = new FleetRolloutRegistry();
  const plan = planOf([makeStep('s1', { hosts: ['10.0.0.1'] })]);
  const rollout = beginFleetRollout(plan, 'chat-1', registry)!;

  feedFleetRollout(registry, rollout.runId, {
    type: 'host-start', planId: 'plan-1', stepId: 's1', host: '10.0.0.1', batch: 0, canary: true,
  });
  feedFleetRollout(registry, rollout.runId, {
    type: 'host-end', planId: 'plan-1', stepId: 's1', host: '10.0.0.1', batch: 0, canary: true,
    status: 'done', reason: 'ok', durationMs: 12,
  });
  feedFleetRollout(registry, rollout.runId, {
    type: 'gate', planId: 'plan-1', stepId: 's1', batch: 0, kind: 'exit-code', passed: true,
  });

  const snapshot = registry.snapshot(rollout.runId);
  assert.equal(snapshot?.hosts[0].status, 'succeeded');
  assert.equal(snapshot?.hosts[0].durationMs, 12);
  assert.equal(snapshot?.gates.length, 1);
});

test('a step boundary is an audit event, not a run-record transition', () => {
  const registry = new FleetRolloutRegistry();
  const plan = planOf([makeStep('s1', { hosts: ['10.0.0.1'] })]);
  const rollout = beginFleetRollout(plan, 'chat-1', registry)!;

  feedFleetRollout(registry, rollout.runId, {
    type: 'step-start', planId: 'plan-1', stepId: 's1', title: 'Step s1',
  });

  const snapshot = registry.snapshot(rollout.runId);
  assert.equal(snapshot?.hosts[0].status, 'pending');
});

// --- the closing phase ----------------------------------------------------------------

test('a completed release with a degraded machine ends as failed, not completed', () => {
  const base = {
    summary: '', done: [], failed: [], skipped: [], degraded: [], restored: [], needsHuman: [],
  };
  assert.equal(phaseFor({ status: 'completed', ...base }), 'completed');
  assert.equal(
    phaseFor({ status: 'completed', ...base, degraded: [{ stepId: 's1', reason: 'boom' }] }),
    'failed',
  );
  assert.equal(phaseFor({ status: 'aborted', ...base }), 'aborted');
  assert.equal(phaseFor({ status: 'rollback-required', ...base }), 'rolling_back');
  assert.equal(phaseFor({ status: 'rolled-back', ...base }), 'rolled_back');
  assert.equal(phaseFor({ status: 'paused', ...base }), 'failed');
  assert.equal(phaseFor({ status: 'not-executable', ...base }), 'failed');
});

test('a rollout left open is closed out, so no dead rollout offers pause and resume', () => {
  const registry = new FleetRolloutRegistry();
  const plan = planOf([makeStep('s1', { hosts: ['10.0.0.1'] })]);
  const rollout = beginFleetRollout(plan, 'chat-1', registry)!;

  endFleetRollout(registry, rollout, undefined);

  assert.equal(registry.snapshot(rollout.runId)?.phase, 'failed');
});

// --- the shared execution ---------------------------------------------------------------

test('a plan runs through the shared scheduler and lands in the run record', async () => {
  const registry = new FleetRolloutRegistry();
  const store = new OpsPlanStore();
  const plan = planOf([makeStep('s1', { hosts: ['10.0.0.1'] })]);
  store.set(plan);
  const { sink, records } = recordingAudit();

  const result = await executeFleetPlan(plan, {
    runner: fakeRunner(),
    store,
    chatSessionId: 'chat-1',
    turnId: 'turn-7',
    permissionMode: 'auto',
    signal: new AbortController().signal,
    registry,
    audit: sink,
    auditTurnId: 'turn-7',
  });

  assert.equal(result.result.status, 'completed');
  assert.ok(result.rollout);
  const snapshot = registry.snapshot(result.rollout!.runId);
  assert.equal(snapshot?.phase, 'completed');
  assert.equal(snapshot?.hosts[0].status, 'succeeded');
  // The step boundary is audited under the chat the plan belongs to.
  const kinds = records.map(record => record.kind);
  assert.ok(kinds.includes('step-start'));
  assert.ok(kinds.includes('step-end'));
  assert.ok(records.every(record => record.turnId === 'turn-7'));
});

test('a plan with no host runs without a run record', async () => {
  const registry = new FleetRolloutRegistry();
  const store = new OpsPlanStore();
  const plan = planOf([makeStep('s1', { hosts: [] })]);
  store.set(plan);

  const result = await executeFleetPlan(plan, {
    runner: fakeRunner(),
    store,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
    signal: new AbortController().signal,
    registry,
  });

  assert.equal(result.rollout, undefined);
  assert.equal(result.result.status, 'completed');
});

test('the caller sees the step events as well', async () => {
  const store = new OpsPlanStore();
  const plan = planOf([makeStep('s1', { hosts: ['10.0.0.1'] })]);
  store.set(plan);
  const events: WaveStepEvent[] = [];

  await executeFleetPlan(plan, {
    runner: fakeRunner(),
    store,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'auto',
    signal: new AbortController().signal,
    registry: new FleetRolloutRegistry(),
    onStepEvent: event => events.push(event),
  });

  assert.deepEqual(events.map(event => event.type), ['step-start', 'host-start', 'host-end', 'step-end']);
});
