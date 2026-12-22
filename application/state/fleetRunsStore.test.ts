import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetFleetRunsStoreForTests,
  abortFleetRollout,
  FLEET_UI_ABORT_REASON,
  dismissRolloutReceipt,
  getFleetRunsSnapshot,
  haltFleetRolloutForRollback,
  pauseFleetRollout,
  resumeFleetRollout,
  selectRolloutForSession,
  subscribeFleetRuns,
} from './fleetRunsStore';
import {
  FleetRolloutRegistry,
  setFleetRolloutRegistry,
  type RolloutHostInit,
} from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import { FleetRunStore, type FleetRunRecord } from '../../infrastructure/ai/harness/fleet/runStore';

const HOSTS: RolloutHostInit[] = [
  { hostId: 'web-1', label: 'web-01', hostname: '10.0.0.11', groupPath: 'prod/web', stepId: 's1' },
  { hostId: 'web-2', label: 'web-02', hostname: '10.0.0.12', groupPath: 'prod/web', stepId: 's1' },
];

function installRegistry(): FleetRolloutRegistry {
  let runs: FleetRunRecord[] = [];
  const registry = new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: { read: () => runs, write: next => { runs = next; } },
      now: () => 1000,
    }),
    now: () => 1000,
  });
  setFleetRolloutRegistry(registry);
  return registry;
}

test('the store publishes every run the registry holds, newest first', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  const unsubscribe = subscribeFleetRuns(() => {});

  registry.begin({ planId: 'plan-1', title: 'first', hosts: HOSTS });
  const second = registry.begin({ planId: 'plan-2', title: 'second', hosts: HOSTS });

  const { runs } = getFleetRunsSnapshot();
  assert.deepEqual(runs.map(run => run.title), ['second', 'first']);
  assert.equal(runs[0].runId, second.runId);
  assert.equal(runs[0].live, true);
  unsubscribe();
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});

test('a mount after the rollout started still sees it', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  registry.begin({ planId: 'plan-1', title: 'already running', hosts: HOSTS });
  assert.deepEqual(getFleetRunsSnapshot().runs, [], 'nothing is cached before a subscription');

  const unsubscribe = subscribeFleetRuns(() => {});
  assert.deepEqual(getFleetRunsSnapshot().runs.map(run => run.title), ['already running']);
  unsubscribe();
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});

test('subscribers hear every transition until the last one leaves', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  let calls = 0;
  const unsubscribe = subscribeFleetRuns(() => { calls += 1; });

  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.recordHostStart(control.runId, { hostId: 'web-1', stepId: 's1' }, { batch: 0 });
  registry.pause(control.runId);
  assert.equal(calls, 3);

  unsubscribe();
  registry.resume(control.runId);
  assert.equal(calls, 3, 'an unsubscribed panel does not re-render');
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});

test('the snapshot reference only changes when the registry does', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  const unsubscribe = subscribeFleetRuns(() => {});
  registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });

  const before = getFleetRunsSnapshot();
  assert.equal(getFleetRunsSnapshot(), before, 'stable between notifications');
  unsubscribe();
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});

test('the card follows the rollout its own chat session owns', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  const mine = registry.begin({
    planId: 'plan-1', title: 'mine', chatSessionId: 'chat-1', hosts: HOSTS,
  });
  registry.begin({ planId: 'plan-2', title: 'theirs', chatSessionId: 'chat-2', hosts: HOSTS });
  const runs = registry.list();

  assert.equal(selectRolloutForSession(runs, 'chat-1')?.runId, mine.runId);
  assert.equal(selectRolloutForSession(runs, 'chat-2')?.title, 'theirs');
  assert.equal(selectRolloutForSession(runs, null), undefined);
  assert.equal(selectRolloutForSession(runs, 'chat-9'), undefined);

  // A finished run is still the session's run — the card reports the outcome.
  registry.end(mine.runId, 'completed');
  assert.equal(selectRolloutForSession(registry.list(), 'chat-1')?.phase, 'completed');
  dismissRolloutReceipt(registry.snapshot(mine.runId)!);
  assert.equal(selectRolloutForSession(registry.list(), 'chat-1'), undefined);
  const next = registry.begin({ planId: 'new', title: 'next', chatSessionId: 'chat-1', hosts: HOSTS });
  assert.equal(selectRolloutForSession(registry.list(), 'chat-1')?.runId, next.runId);
  dismissRolloutReceipt(registry.snapshot(next.runId)!);
  assert.equal(selectRolloutForSession(registry.list(), 'chat-1')?.live, true);
  registry.end(next.runId, 'aborted');
  dismissRolloutReceipt(registry.snapshot(next.runId)!);
  assert.equal(selectRolloutForSession(registry.list(), 'chat-1'), undefined);
  assert.equal(selectRolloutForSession(registry.list(), 'chat-2')?.title, 'theirs');
  assert.equal(registry.history().filter(run => run.chatSessionId === 'chat-1').length, 2);
  setFleetRolloutRegistry(undefined);
});

test('the card steers a rollout through the same registry the model steers it through', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });

  assert.equal(pauseFleetRollout(control.runId).snapshot?.phase, 'paused');
  assert.equal(resumeFleetRollout(control.runId).snapshot?.phase, 'running');

  const aborted = abortFleetRollout(control.runId);
  assert.equal(aborted.snapshot?.phase, 'aborted');
  assert.equal(control.signal.reason, FLEET_UI_ABORT_REASON);
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});

test('a rollback from the card halts the run and names the machines to undo', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'rollout', hosts: HOSTS });
  registry.recordHostStart(control.runId, { hostId: 'web-1', stepId: 's1' }, { batch: 0 });
  registry.recordHostEnd(
    control.runId,
    { hostId: 'web-1', stepId: 's1' },
    { status: 'succeeded', exitCode: 0, durationMs: 8 },
    { batch: 0, canary: true },
  );
  registry.recordHostStart(control.runId, { hostId: 'web-2', stepId: 's1' }, { batch: 1 });

  const result = haltFleetRolloutForRollback(control.runId);
  assert.equal('error' in result, false);
  if ('error' in result) return;

  assert.equal(result.stopped, true);
  assert.equal(result.phase, 'aborted');
  assert.deepEqual(result.changedHosts, [{ hostId: 'web-1', label: 'web-01' }]);
  // A host caught mid-command may have changed too — the inverse plan covers it.
  assert.deepEqual(result.inconclusiveHosts, [{ hostId: 'web-2', label: 'web-02' }]);
  assert.match(result.nextStep, /Propose the inverse operations/);
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});
