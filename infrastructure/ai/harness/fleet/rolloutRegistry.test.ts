import test from 'node:test';
import assert from 'node:assert/strict';

import { FleetRunStore, type FleetRunRecord } from './runStore';
import { FleetRolloutRegistry, type RolloutHostInit } from './rolloutRegistry';
import type { AuditInput } from '../policy/auditLog';

const HOSTS: RolloutHostInit[] = [
  { hostId: 'web-1', label: 'web-01', hostname: '10.0.0.10', groupPath: 'prod/web', stepId: 's1' },
  { hostId: 'api-1', label: 'api-01', hostname: '10.0.0.11', groupPath: 'prod/web', stepId: 's1' },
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

test('beginning a rollout opens one record per host task', () => {
  const registry = makeRegistry();
  const control = registry.begin({
    planId: 'plan-1',
    title: 'Upgrade nginx on prod/web',
    chatSessionId: 'chat-1',
    groupPath: 'prod/web',
    hosts: HOSTS,
  });

  const snapshot = registry.snapshot(control.runId);
  assert.equal(snapshot?.phase, 'running');
  assert.equal(snapshot?.live, true);
  assert.equal(snapshot?.title, 'Upgrade nginx on prod/web');
  assert.equal(snapshot?.planId, 'plan-1');
  assert.equal(snapshot?.chatSessionId, 'chat-1');
  assert.equal(snapshot?.hosts.length, 2);
  assert.equal(snapshot?.hosts[0].label, 'web-01');
  assert.equal(control.isPaused(), false);
  assert.equal(control.signal.aborted, false);
});

test('a pause holds the scheduler until the rollout is resumed', async () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });

  assert.equal(registry.pause(control.runId).ok, true);
  assert.equal(registry.snapshot(control.runId)?.phase, 'paused');

  let released = false;
  const waiting = control.waitWhilePaused().then(() => { released = true; });
  await Promise.resolve();
  assert.equal(released, false, 'the scheduler is parked at the batch boundary');

  assert.equal(registry.resume(control.runId).ok, true);
  await waiting;
  assert.equal(released, true);
  assert.equal(registry.snapshot(control.runId)?.phase, 'running');
});

test('an abort wakes a parked scheduler and stops the rollout', async () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.pause(control.runId);
  const waiting = control.waitWhilePaused();

  const result = registry.abort(control.runId, 'The user stopped the rollout.');
  assert.equal(result.ok, true);
  await waiting;
  assert.equal(control.signal.aborted, true);
  assert.equal(control.signal.reason, 'The user stopped the rollout.');
  assert.equal(control.isPaused(), false);
  assert.equal(registry.snapshot(control.runId)?.phase, 'aborted');
});

test('a turn abort releases a parked waiter without aborting the rollout', async () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.pause(control.runId);

  const turn = new AbortController();
  const waiting = control.waitWhilePaused(turn.signal);
  turn.abort();
  await waiting;

  assert.equal(control.signal.aborted, false, 'the turn died, the rollout did not');
  assert.equal(control.isPaused(), true, 'still paused — a later resume must not hang');
  registry.resume(control.runId);
  assert.equal(registry.snapshot(control.runId)?.phase, 'running');
});

test('ending a paused rollout does not leave a waiter parked forever', async () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.pause(control.runId);
  const waiting = control.waitWhilePaused();

  registry.end(control.runId, 'failed');
  await waiting;
  assert.equal(registry.snapshot(control.runId)?.phase, 'failed');
  assert.equal(registry.snapshot(control.runId)?.live, false);
});

test('per-host outcomes and gate verdicts land in the snapshot', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });

  registry.recordHostStart(control.runId, { hostId: 'web-1', stepId: 's1' });
  assert.equal(registry.snapshot(control.runId)?.hosts[0].status, 'running');

  registry.recordHostEnd(control.runId, { hostId: 'web-1', stepId: 's1' }, {
    status: 'succeeded',
    exitCode: 0,
    durationMs: 12,
  });
  registry.recordGate(control.runId, { stepId: 's1', batch: 0, kind: 'command', passed: true });

  const snapshot = registry.snapshot(control.runId);
  assert.equal(snapshot?.hosts[0].status, 'succeeded');
  assert.equal(snapshot?.hosts[0].exitCode, 0);
  assert.equal(snapshot?.hosts[1].status, 'pending', 'the other machine has not run yet');
  assert.deepEqual(snapshot?.gates, [
    { stepId: 's1', batch: 0, kind: 'command', passed: true, at: 1000 },
  ]);
});

test('the gate verdicts survive the rollout being closed out', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.recordGate(control.runId, { stepId: 's1', batch: 0, kind: 'exit-code', passed: true });
  registry.recordGate(control.runId, {
    stepId: 's1',
    batch: 1,
    kind: 'command',
    passed: false,
    reason: 'Health probe exited with code 1.',
  });

  registry.end(control.runId, 'failed');

  const snapshot = registry.snapshot(control.runId);
  assert.equal(snapshot?.live, false);
  assert.deepEqual(snapshot?.gates.map(gate => [gate.batch, gate.passed]), [[0, true], [1, false]]);
  assert.equal(snapshot?.gates[1].reason, 'Health probe exited with code 1.');
});

test('controlling a rollout that is not in flight says why nothing happened', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.end(control.runId, 'completed');

  const finished = registry.pause(control.runId);
  assert.equal(finished.ok, false);
  assert.match(finished.reason!, /not in flight \(it is completed\)/);
  assert.equal(registry.snapshot(control.runId)?.phase, 'completed', 'still readable as history');

  const unknown = registry.abort('run_nope');
  assert.equal(unknown.ok, false);
  assert.match(unknown.reason!, /No rollout "run_nope" is known to this app instance/);
});

test('pause and resume are idempotent', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  assert.equal(registry.pause(control.runId).ok, true);
  assert.equal(registry.pause(control.runId).snapshot?.phase, 'paused');
  assert.equal(registry.resume(control.runId).ok, true);
  assert.equal(registry.resume(control.runId).snapshot?.phase, 'running');
});

test('find resolves a run by id, by plan, or as the live one for a chat', () => {
  const registry = makeRegistry();
  const first = registry.begin({ planId: 'plan-1', title: 'a', chatSessionId: 'chat-1', hosts: HOSTS });
  const second = registry.begin({ planId: 'plan-2', title: 'b', chatSessionId: 'chat-2', hosts: HOSTS });

  assert.equal(registry.find({ runId: first.runId })?.planId, 'plan-1');
  assert.equal(registry.find({ planId: 'plan-2' })?.runId, second.runId);
  assert.equal(registry.find({ chatSessionId: 'chat-1' })?.runId, first.runId);
  assert.equal(registry.find({})?.runId, second.runId, 'the most recent live run wins');

  registry.end(first.runId, 'completed');
  assert.equal(registry.find({ chatSessionId: 'chat-1' }), undefined, 'a finished run is not live');
  assert.equal(registry.find({ planId: 'plan-1' })?.runId, first.runId, 'but it is still findable');
});

test('the history keeps finished rollouts, newest first, bounded on request', () => {
  const registry = makeRegistry();
  const first = registry.begin({ planId: 'plan-1', title: 'a', hosts: HOSTS });
  const second = registry.begin({ planId: 'plan-2', title: 'b', hosts: HOSTS });
  registry.end(first.runId, 'completed');

  assert.deepEqual(registry.history().map(run => run.title), ['b', 'a']);
  assert.equal(registry.list(1).length, 1);
  assert.equal(registry.list(1)[0].runId, second.runId, 'the newest run comes first');
  assert.deepEqual(registry.list().map(run => run.live), [true, false]);
});

test('subscribers hear every change until they unsubscribe', () => {
  const registry = makeRegistry();
  let calls = 0;
  const unsubscribe = registry.subscribe(() => { calls += 1; });

  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.pause(control.runId);
  unsubscribe();
  registry.resume(control.runId);

  assert.equal(calls, 2);
});

// --- the audit trail (spec.md §3.1) ------------------------------------------
//
// The registry is the single writer, so a transition is recorded exactly once
// whether the scheduler, a fleet capability or the rollout card caused it.

interface AuditEntry {
  chatSessionId: string;
  input: AuditInput;
}

function makeAuditedRegistry(): { registry: FleetRolloutRegistry; entries: AuditEntry[] } {
  let runs: FleetRunRecord[] = [];
  const entries: AuditEntry[] = [];
  const registry = new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: { read: () => runs, write: next => { runs = next; } },
      now: () => 1000,
    }),
    now: () => 1000,
    audit: { record: (chatSessionId, input) => { entries.push({ chatSessionId, input }); } },
  });
  return { registry, entries };
}

test('a rollout writes its whole life to the audit trail of the chat that owns it', () => {
  const { registry, entries } = makeAuditedRegistry();
  const control = registry.begin({
    planId: 'plan-1',
    title: 'Upgrade nginx on prod/web',
    chatSessionId: 'chat-1',
    groupPath: 'prod/web',
    hosts: HOSTS,
  });
  registry.recordHostStart(control.runId, { hostId: 'web-1', stepId: 's1' }, { batch: 0, canary: true });
  registry.recordHostEnd(
    control.runId,
    { hostId: 'web-1', stepId: 's1' },
    { status: 'succeeded', exitCode: 0, durationMs: 12 },
    { batch: 0, canary: true },
  );
  registry.recordGate(control.runId, { stepId: 's1', batch: 0, kind: 'command', passed: true });
  registry.pause(control.runId);
  registry.resume(control.runId);
  registry.recordHostStart(control.runId, { hostId: 'api-1', stepId: 's1' }, { batch: 1 });
  registry.recordHostEnd(
    control.runId,
    { hostId: 'api-1', stepId: 's1' },
    { status: 'failed', reason: 'nginx -t failed' },
    { batch: 1 },
  );
  registry.recordGate(control.runId, {
    stepId: 's1', batch: 1, kind: 'exit-code', passed: false, reason: 'api-01 exited 1',
  });
  registry.end(control.runId, 'failed');

  const records = entries.map(entry => entry.input);
  assert.deepEqual(records.map(record => record.status), [
    'started', 'host-start', 'host-end', 'gate-passed', 'paused', 'resumed',
    'host-start', 'host-end', 'gate-failed', 'failed',
  ]);
  assert.ok(
    entries.every(entry => entry.chatSessionId === 'chat-1'),
    'the chat session that owns the run is the audit key',
  );
  for (const record of records) {
    assert.equal(record.kind, 'rollout');
    assert.equal(record.rolloutId, control.runId);
    assert.equal(record.planId, 'plan-1');
    assert.equal(record.groupPath, 'prod/web');
  }

  assert.match(records[0].message!, /2 host\(s\) in prod\/web/);
  assert.deepEqual(records[1].target, { hostId: 'web-1', hostname: '10.0.0.10' });
  assert.equal(records[1].batch, 0);
  assert.equal(records[1].stepId, 's1');
  assert.match(records[1].message!, /web-01 started as the canary/);
  assert.equal(records[2].isError, false);
  assert.equal(records[2].durationMs, 12);
  assert.equal(records[7].isError, true);
  assert.equal(records[7].batch, 1);
  assert.match(records[7].message!, /api-01 ended failed: nginx -t failed/);
  assert.match(records[8].message!, /exit-code gate for batch 1 failed: api-01 exited 1/);
  assert.match(records[9].message!, /1 of 2 host\(s\) succeeded, 1 failed/);
});

test('an abort raised from outside the turn is audited with its reason', () => {
  const { registry, entries } = makeAuditedRegistry();
  const control = registry.begin({
    planId: 'plan-1', title: 'rollout', chatSessionId: 'chat-1', hosts: HOSTS,
  });

  registry.abort(control.runId, 'The user asked to stop.');

  const aborted = entries[1].input;
  assert.equal(aborted.status, 'aborted');
  assert.match(aborted.message!, /The user asked to stop\./);
  assert.match(aborted.message!, /hosts already changed stay changed/);
});

test('a control that changes nothing writes nothing', () => {
  const { registry, entries } = makeAuditedRegistry();
  const control = registry.begin({
    planId: 'plan-1', title: 'rollout', chatSessionId: 'chat-1', hosts: HOSTS,
  });

  registry.pause(control.runId);
  registry.pause(control.runId);
  registry.resume(control.runId);
  registry.resume(control.runId);

  assert.deepEqual(entries.map(entry => entry.input.status), ['started', 'paused', 'resumed']);
});

test('a rollout with no chat session has no audit file to land in', () => {
  const { registry, entries } = makeAuditedRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });

  registry.recordHostStart(control.runId, { hostId: 'web-1' }, { batch: 0 });
  registry.pause(control.runId);
  registry.end(control.runId, 'completed');

  assert.deepEqual(entries, []);
});
