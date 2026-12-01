import test from 'node:test';
import assert from 'node:assert/strict';

import { FleetRunStore, type FleetHostInit, type FleetRunRecord, type FleetRunStorage } from './runStore';

const HOSTS: FleetHostInit[] = [
  { hostId: 'web-1', hostname: '10.0.0.10', label: 'web-01', groupPath: 'prod/web' },
  { hostId: 'api-1', hostname: '10.0.0.11', label: 'api-01', groupPath: 'prod/web' },
];

function makeStorage(): FleetRunStorage & { snapshot: () => FleetRunRecord[] } {
  let runs: FleetRunRecord[] = [];
  return {
    read: () => runs,
    write: next => { runs = next; },
    snapshot: () => runs,
  };
}

test('a run starts with one pending record per machine', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({
    title: 'Upgrade nginx on prod/web',
    planId: 'plan-1',
    groupPath: 'prod/web',
    chatSessionId: 'chat-1',
    hosts: HOSTS,
  });

  assert.equal(run.status, 'running');
  assert.equal(run.hosts.length, 2);
  assert.equal(run.hosts[0].status, 'pending');
  assert.equal(run.hosts[0].label, 'web-01');
  assert.equal(run.hosts[0].groupPath, 'prod/web');
  assert.equal(run.chatSessionId, 'chat-1');
  assert.equal(run.groupPath, 'prod/web');
  assert.equal(run.planId, 'plan-1');
  assert.equal(run.title, 'Upgrade nginx on prod/web');
});

test('a machine result is written back to the run', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({ title: 'nginx -t', hosts: HOSTS });

  store.markRunning(run.runId, { hostId: 'web-1' });
  store.recordHost(run.runId, { hostId: 'web-1' }, {
    status: 'succeeded',
    exitCode: 0,
    stdout: 'ok',
    durationMs: 42,
    finishedAt: 1100,
  });
  store.setRunStatus(run.runId, 'completed');

  const stored = store.getRun(run.runId);
  assert.equal(stored?.status, 'completed');
  assert.equal(stored?.hosts[0].status, 'succeeded');
  assert.equal(stored?.hosts[0].exitCode, 0);
  assert.equal(stored?.hosts[0].stdout, 'ok');
  assert.equal(stored?.hosts[0].durationMs, 42);
  assert.equal(stored?.hosts[0].finishedAt, 1100);
  assert.equal(stored?.hosts[1].status, 'pending', 'the other machine is untouched');
});

test('the same machine in two steps keeps two records', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({
    title: 'restart then verify',
    hosts: [
      { hostId: 'web-1', label: 'web-01', stepId: 's1' },
      { hostId: 'web-1', label: 'web-01', stepId: 's2' },
    ],
  });

  store.recordHost(run.runId, { hostId: 'web-1', stepId: 's2' }, { status: 'succeeded', exitCode: 0 });

  const [first, second] = store.getRun(run.runId)!.hosts;
  assert.equal(first.status, 'pending');
  assert.equal(second.status, 'succeeded');
});

test('a gate verdict is kept with the run', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({ title: 'rollout', hosts: HOSTS });
  assert.deepEqual(run.gates, []);

  store.appendGate(run.runId, { stepId: 's1', batch: 0, kind: 'exit-code', passed: true, at: 1000 });
  store.appendGate('no-such-run', { stepId: 's1', batch: 0, kind: 'ask', passed: false, at: 1000 });

  assert.deepEqual(store.getRun(run.runId)?.gates, [
    { stepId: 's1', batch: 0, kind: 'exit-code', passed: true, at: 1000 },
  ]);
});

test('a pause is a status the run comes back from', () => {
  const store = new FleetRunStore({ storage: makeStorage() });
  const run = store.createRun({ title: 'rollout', hosts: HOSTS });
  store.setRunStatus(run.runId, 'paused');
  assert.equal(store.getRun(run.runId)?.status, 'paused');
  store.setRunStatus(run.runId, 'running');
  assert.equal(store.getRun(run.runId)?.status, 'running');
});

test('a result for an unknown machine or run is ignored', () => {
  const store = new FleetRunStore({ storage: makeStorage() });
  const run = store.createRun({ title: 'nginx -t', hosts: HOSTS });
  store.recordHost(run.runId, { hostId: 'nope' }, { status: 'succeeded', exitCode: 0 });
  store.recordHost('no-such-run', { hostId: 'web-1' }, { status: 'succeeded', exitCode: 0 });
  assert.equal(store.getRun(run.runId)?.hosts.length, 2);
  assert.equal(store.getRun(run.runId)?.hosts.every(host => host.status === 'pending'), true);
});

test('only the most recent runs are kept', () => {
  const storage = makeStorage();
  const store = new FleetRunStore({ storage, maxRuns: 2 });
  const first = store.createRun({ title: 'a', hosts: HOSTS });
  const second = store.createRun({ title: 'b', hosts: HOSTS });
  const third = store.createRun({ title: 'c', hosts: HOSTS });

  const ids = store.listRuns().map(run => run.runId);
  assert.equal(ids.length, 2);
  assert.ok(ids.includes(third.runId));
  assert.ok(ids.includes(second.runId));
  assert.ok(!ids.includes(first.runId));
  assert.equal(storage.snapshot().length, 2, 'the dropped run is gone from storage too');
});

test('a run survives a restart', () => {
  const storage = makeStorage();
  const first = new FleetRunStore({ storage, now: () => 1000 });
  const run = first.createRun({ title: 'nginx -t', planId: 'plan-1', hosts: HOSTS });
  first.recordHost(run.runId, { hostId: 'web-1' }, {
    status: 'succeeded',
    exitCode: 0,
    stdout: 'ok',
    durationMs: 10,
    finishedAt: 1050,
  });

  // A new store over the same storage is what the app sees after a restart.
  const restarted = new FleetRunStore({ storage });
  const restored = restarted.getRun(run.runId);
  assert.equal(restored?.title, 'nginx -t');
  assert.equal(restored?.planId, 'plan-1');
  assert.equal(restored?.hosts[0].status, 'succeeded');
  assert.equal(restored?.hosts[0].stdout, 'ok');
});

test('a corrupt storage payload is ignored rather than crashing', () => {
  const store = new FleetRunStore({
    storage: { read: () => 'not an array' as unknown as FleetRunRecord[], write: () => {} },
  });
  assert.deepEqual(store.listRuns(), []);
});

test('clearing drops every run', () => {
  const store = new FleetRunStore({ storage: makeStorage() });
  store.createRun({ title: 'a', hosts: HOSTS });
  store.clear();
  assert.deepEqual(store.listRuns(), []);
});

test('a run knows the environment it happened in', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({
    title: 'Upgrade nginx on prod/web',
    groupPath: 'prod/web',
    hosts: HOSTS,
  });

  assert.deepEqual(run.scopePaths, ['prod']);
});

test('a run over machines of two environments belongs to both', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({
    title: 'hand-picked',
    hosts: [
      { hostId: 'web-1', label: 'web-01', groupPath: 'prod/web' },
      { hostId: 'stage-1', label: 'stage-01', groupPath: 'staging/web' },
    ],
  });

  assert.deepEqual(run.scopePaths, ['prod', 'staging']);
});

test('a run over machines that belong to no group is in the ungrouped scope', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({
    title: 'loose machine',
    hosts: [{ hostId: 'loose-1', label: 'loose-01' }],
  });

  assert.deepEqual(run.scopePaths, ['']);
});

test('a scope sees only the runs that touched it', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  store.createRun({ title: 'prod one', groupPath: 'prod/web', hosts: HOSTS });
  store.createRun({
    title: 'staging one',
    groupPath: 'staging',
    hosts: [{ hostId: 'stage-1', label: 'stage-01', groupPath: 'staging/web' }],
  });

  const titles = (scope?: string | null) => store.listRuns(scope).map(run => run.title);
  assert.deepEqual(titles('prod'), ['prod one']);
  assert.deepEqual(titles('staging'), ['staging one']);
  assert.deepEqual(titles(null).sort(), ['prod one', 'staging one']);
  assert.equal(titles().length, 2);
});

test('a run written before the fleet was scoped is read back into its scope', () => {
  const storage = makeStorage();
  const legacy = {
    runId: 'run_legacy',
    title: 'old prod run',
    groupPath: 'prod/web',
    status: 'completed',
    createdAt: 1,
    updatedAt: 2,
    hosts: [{ hostId: 'web-1', label: 'web-01', groupPath: 'prod/web', status: 'succeeded', exitCode: 0, durationMs: 1 }],
    gates: [],
  } as unknown as FleetRunRecord;
  storage.write([legacy]);

  const store = new FleetRunStore({ storage });
  assert.deepEqual(store.listRuns('prod').map(run => run.runId), ['run_legacy']);
  assert.deepEqual(store.listRuns('staging'), []);
});
