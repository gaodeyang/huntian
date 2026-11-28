import test from 'node:test';
import assert from 'node:assert/strict';

import { FleetRunStore, type FleetRunRecord } from './runStore';
import { FleetRolloutRegistry } from './rolloutRegistry';
import {
  _resetFleetTargetResolverForTests,
  setFleetTargetResolver,
} from './targetRegistry';
import {
  executeFleetCapability,
  executeFleetRolloutControl,
  executeFleetRolloutRollback,
  executeFleetRolloutStatus,
  executeFleetTargetsResolve,
  type FleetControlView,
  type FleetRollbackView,
  type FleetRolloutHistoryView,
  type FleetRolloutView,
  type FleetTargetsView,
} from './tools';

const HOSTS = [
  { hostId: 'web-1', label: 'web-01', hostname: '10.0.0.10', groupPath: 'prod/web' },
  { hostId: 'web-2', label: 'web-02', hostname: '10.0.0.11', groupPath: 'prod/web/canary' },
];

function makeRegistry(): FleetRolloutRegistry {
  let runs: FleetRunRecord[] = [];
  return new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: { read: () => runs, write: next => { runs = next; } },
      now: () => 1000,
    }),
    now: () => 1000,
  });
}

/** The error a fleet tool returns instead of a result. */
function failureOf(result: unknown): string {
  const error = (result as { error?: unknown }).error;
  assert.equal(typeof error, 'string', 'expected the tool to fail');
  return String(error);
}

function withTargets(run: () => unknown): unknown {
  setFleetTargetResolver(group => (group === 'prod/web'
    ? HOSTS.map(({ hostId, hostname, groupPath, label }) => ({ hostId, hostname, groupPath, label }))
    : []));
  try {
    return run();
  } finally {
    _resetFleetTargetResolverForTests();
  }
}

test('resolving a group lists the machines a rollout would touch', () => {
  const result = withTargets(
    () => executeFleetTargetsResolve({ group: ' prod/web ' }),
  ) as FleetTargetsView;
  assert.equal(result.hostCount, 2);
  assert.deepEqual(result.hosts.map(host => host.hostId), ['web-1', 'web-2']);
  assert.equal(result.hosts[0].hostname, '10.0.0.10');
});

test('resolving targets says so when the group is empty or missing', () => {
  assert.match(
    failureOf(executeFleetTargetsResolve({})),
    /group is required/,
  );
  const empty = withTargets(
    () => executeFleetTargetsResolve({ group: 'prod/db' }),
  ) as FleetTargetsView;
  assert.equal(empty.hostCount, 0);
  assert.match(empty.note!, /No saved host is in "prod\/db"/);
});

test('resolving targets needs the app to have registered a resolver', () => {
  _resetFleetTargetResolverForTests();
  assert.match(
    failureOf(executeFleetTargetsResolve({ group: 'prod/web' })),
    /unavailable in this environment/,
  );
});

test('status defaults to the rollout this chat is running', () => {
  const registry = makeRegistry();
  registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });
  registry.begin({ planId: 'plan-2', title: 'redis', chatSessionId: 'chat-2', hosts: HOSTS });

  const mine = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status',
    args: {},
    chatSessionId: 'chat-1',
    registry,
  }) as FleetRolloutView;
  assert.equal(mine.planId, 'plan-1');
  assert.equal(mine.phase, 'running');
  assert.equal(mine.live, true);
  assert.deepEqual(mine.counts, { pending: 2 });
  assert.equal(mine.hosts[0].label, 'web-01');
});

test('status resolves by run id or by plan id', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });

  const byRun = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: { runId: control.runId }, registry,
  }) as FleetRolloutView;
  assert.equal(byRun.runId, control.runId);

  const byPlan = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: { planId: 'plan-1' }, registry,
  }) as FleetRolloutView;
  assert.equal(byPlan.runId, control.runId);
});

test('status with a limit lists the recent rollouts instead of resolving one', () => {
  const registry = makeRegistry();
  const first = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });
  registry.begin({ planId: 'plan-2', title: 'redis', hosts: HOSTS });
  registry.recordHostEnd(first.runId, { hostId: 'web-1' }, { status: 'succeeded', exitCode: 0 });
  registry.end(first.runId, 'completed');

  const history = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: { limit: 1 }, registry,
  }) as FleetRolloutHistoryView;
  assert.equal(history.rollouts.length, 1);
  assert.equal(history.rollouts[0].title, 'redis');
  assert.equal(history.rollouts[0].live, true);
  assert.deepEqual(Object.keys(history.rollouts[0]).sort(), [
    'failed', 'hostCount', 'live', 'phase', 'planId', 'runId', 'startedAt', 'succeeded', 'title',
  ], 'the history view stays brief');
});

test('status says what to do when no rollout matches', () => {
  const registry = makeRegistry();
  const result = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: {}, chatSessionId: 'chat-1', registry,
  });
  assert.match(failureOf(result), /No fleet rollout matches this chat/);
  assert.match(failureOf(result), /fleet_rollout_status with limit/);
});

test('pause and resume drive the rollout this chat is running', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });

  const paused = executeFleetRolloutControl('pause', {
    capabilityId: 'fleet.rollout.pause', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetControlView;
  assert.equal(paused.ok, true);
  assert.equal(paused.action, 'pause');
  assert.equal(paused.phase, 'paused');
  assert.equal(registry.snapshot(control.runId)?.phase, 'paused');

  const resumed = executeFleetRolloutControl('resume', {
    capabilityId: 'fleet.rollout.resume', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetControlView;
  assert.equal(resumed.phase, 'running');
});

test('abort records the reason the model gave', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });

  const result = executeFleetRolloutControl('abort', {
    capabilityId: 'fleet.rollout.abort',
    args: { reason: 'The user asked to stop.' },
    chatSessionId: 'chat-1',
    registry,
  }) as FleetControlView;
  assert.equal(result.ok, true);
  assert.equal(registry.snapshot(control.runId)?.phase, 'aborted');
  assert.equal(control.signal.reason, 'The user asked to stop.');
});

test('controlling a rollout that is not in flight reports why', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });
  registry.end(control.runId, 'completed');

  const finished = executeFleetRolloutControl('pause', {
    capabilityId: 'fleet.rollout.pause', args: { runId: control.runId }, registry,
  });
  assert.match(failureOf(finished), /not in flight \(it is completed\)/);

  const none = executeFleetRolloutControl('pause', {
    capabilityId: 'fleet.rollout.pause', args: {}, chatSessionId: 'chat-1', registry,
  });
  assert.match(failureOf(none), /No fleet rollout is running in this chat/);
});

test('rollback halts a live rollout and names the machines it changed', () => {
  const registry = makeRegistry();
  const control = registry.begin({
    planId: 'plan-1',
    title: 'nginx',
    chatSessionId: 'chat-1',
    hosts: HOSTS.map(host => ({ ...host, stepId: 's1' })),
  });
  registry.recordHostEnd(control.runId, { hostId: 'web-1', stepId: 's1' }, {
    status: 'succeeded',
    exitCode: 0,
  });
  registry.recordHostEnd(control.runId, { hostId: 'web-2', stepId: 's1' }, {
    status: 'failed',
    exitCode: 1,
    reason: 'nginx -t failed',
  });

  const result = executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetRollbackView;
  assert.equal(result.ok, true);
  assert.equal(result.stopped, true);
  assert.equal(registry.snapshot(control.runId)?.phase, 'aborted');
  assert.deepEqual(result.changedHosts, [{ hostId: 'web-1', label: 'web-01' }]);
  assert.deepEqual(result.inconclusiveHosts, [{ hostId: 'web-2', label: 'web-02' }]);
  assert.match(result.nextStep, /plan_propose/);
});

test('rolling back a finished rollout reports without touching it', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });
  registry.recordHostEnd(control.runId, { hostId: 'web-1' }, { status: 'succeeded', exitCode: 0 });
  registry.end(control.runId, 'completed');

  const result = executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback', args: { runId: control.runId }, registry,
  }) as FleetRollbackView;
  assert.equal(result.stopped, false);
  assert.equal(result.phase, 'completed');
  assert.deepEqual(result.changedHosts, [{ hostId: 'web-1', label: 'web-01' }]);
});

test('rolling back before anything ran has nothing to undo', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });

  const result = executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback', args: { runId: control.runId }, registry,
  }) as FleetRollbackView;
  assert.equal(result.stopped, true);
  assert.deepEqual(result.changedHosts, []);
  assert.equal(result.nextStep, 'No machine ran a step, so there is nothing to undo.');
});

test('the dispatcher routes every fleet capability', () => {
  const registry = makeRegistry();
  registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });

  const status = executeFleetCapability({
    capabilityId: 'fleet.rollout.status', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetRolloutView;
  assert.equal(status.planId, 'plan-1');

  const paused = executeFleetCapability({
    capabilityId: 'fleet.rollout.pause', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetControlView;
  assert.equal(paused.phase, 'paused');

  const unknown = executeFleetCapability({
    capabilityId: 'fleet.rollout.explode', args: {}, registry,
  });
  assert.match(failureOf(unknown), /No fleet executor registered for "fleet.rollout.explode"/);
});

test('the dispatcher resolves fleet targets through the registered resolver', () => {
  const result = withTargets(() => executeFleetCapability({
    capabilityId: 'fleet.targets.resolve', args: { group: 'prod/web' },
  })) as FleetTargetsView;
  assert.equal(result.hostCount, 2);
});
