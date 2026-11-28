import test from 'node:test';
import assert from 'node:assert/strict';

import { FleetRunStore, type FleetRunRecord, type FleetRunStorage } from './runStore';
import type { FleetTarget } from './types';

const TARGETS: FleetTarget[] = [
  { hostId: 'web-1', hostname: '10.0.0.10', label: 'web-1', groupPath: 'prod/web' },
  { hostId: 'api-1', hostname: '10.0.0.11', label: 'api-1', groupPath: 'prod/web' },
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
    command: 'nginx -t',
    groupPath: 'prod/web',
    chatSessionId: 'chat-1',
    targets: TARGETS,
  });

  assert.equal(run.status, 'running');
  assert.equal(run.hosts.length, 2);
  assert.equal(run.hosts[0].status, 'pending');
  assert.equal(run.hosts[0].groupPath, 'prod/web');
  assert.equal(run.chatSessionId, 'chat-1');
  assert.equal(run.groupPath, 'prod/web');
  assert.equal(run.command, 'nginx -t');
});

test('a machine result is written back to the run', () => {
  const store = new FleetRunStore({ storage: makeStorage(), now: () => 1000 });
  const run = store.createRun({ command: 'nginx -t', targets: TARGETS });

  store.markRunning(run.runId, 'web-1');
  store.recordHostResult(run.runId, {
    hostId: 'web-1',
    hostname: '10.0.0.10',
    label: 'web-1',
    status: 'succeeded',
    exitCode: 0,
    stdout: 'ok',
    stderr: '',
    durationMs: 42,
    finishedAt: 1100,
  });
  store.finishRun(run.runId, 'completed');

  const stored = store.getRun(run.runId);
  assert.equal(stored?.status, 'completed');
  assert.equal(stored?.hosts[0].status, 'succeeded');
  assert.equal(stored?.hosts[0].exitCode, 0);
  assert.equal(stored?.hosts[0].stdout, 'ok');
  assert.equal(stored?.hosts[0].durationMs, 42);
  assert.equal(stored?.hosts[0].finishedAt, 1100);
  assert.equal(stored?.hosts[1].status, 'pending', 'the other machine is untouched');
});

test('a result for an unknown machine or run is ignored', () => {
  const store = new FleetRunStore({ storage: makeStorage() });
  const run = store.createRun({ command: 'nginx -t', targets: TARGETS });
  store.recordHostResult(run.runId, {
    hostId: 'nope', hostname: 'x', label: 'x', status: 'succeeded',
    exitCode: 0, stdout: '', stderr: '', durationMs: 1,
  });
  store.recordHostResult('no-such-run', {
    hostId: 'web-1', hostname: 'x', label: 'x', status: 'succeeded',
    exitCode: 0, stdout: '', stderr: '', durationMs: 1,
  });
  assert.equal(store.getRun(run.runId)?.hosts.length, 2);
  assert.equal(store.getRun(run.runId)?.hosts.every(host => host.status === 'pending'), true);
});

test('only the most recent runs are kept', () => {
  const storage = makeStorage();
  const store = new FleetRunStore({ storage, maxRuns: 2 });
  const first = store.createRun({ command: 'a', targets: TARGETS });
  const second = store.createRun({ command: 'b', targets: TARGETS });
  const third = store.createRun({ command: 'c', targets: TARGETS });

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
  const run = first.createRun({ command: 'nginx -t', targets: TARGETS });
  first.recordHostResult(run.runId, {
    hostId: 'web-1', hostname: '10.0.0.10', label: 'web-1', status: 'succeeded',
    exitCode: 0, stdout: 'ok', stderr: '', durationMs: 10, finishedAt: 1050,
  });

  // A new store over the same storage is what the app sees after a restart.
  const restarted = new FleetRunStore({ storage });
  const restored = restarted.getRun(run.runId);
  assert.equal(restored?.command, 'nginx -t');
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
  store.createRun({ command: 'a', targets: TARGETS });
  store.clear();
  assert.deepEqual(store.listRuns(), []);
});
