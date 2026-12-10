import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetFleetDraftStoreForTests,
  applyFleetDraftPatch,
  getFleetDraftSnapshot,
  markFleetDraftReleased,
  resetFleetDraft,
  setFleetDraftContext,
  setFleetDraftScope,
  subscribeFleetDraft,
} from './fleetDraftStore';
import type { Host } from '../../domain/models';

function host(id: string, group: string): Host {
  return {
    id,
    hostname: `${id}.example.com`,
    label: id,
    group,
    protocol: 'ssh',
    username: 'ops',
    password: '',
    privateKey: '',
    passphrase: '',
  } as unknown as Host;
}

const HOSTS: Host[] = [
  host('h1', 'prod/web'),
  host('h2', 'prod/web'),
  host('h3', 'prod/db'),
  host('h4', 'staging/web'),
];

function install(): void {
  _resetFleetDraftStoreForTests();
  setFleetDraftContext({ hosts: HOSTS, customGroups: ['prod/web', 'prod/db'], groupConfigs: [] });
}

test('the snapshot is a stable reference between changes', () => {
  install();
  const first = getFleetDraftSnapshot();
  assert.equal(getFleetDraftSnapshot(), first);

  applyFleetDraftPatch({ goal: 'Upgrade nginx' });
  const second = getFleetDraftSnapshot();
  assert.notEqual(second, first);
  assert.equal(getFleetDraftSnapshot(), second);
});

test('a fresh draft says nothing and is not ready', () => {
  install();
  const state = getFleetDraftSnapshot();
  assert.equal(state.hasContent, false);
  assert.equal(state.ready, false);
  assert.equal(state.selector, null);
  assert.deepEqual(state.hostIds, []);
  assert.equal(state.summary.hostCount, 0);
});

test('a patch changes what it names and leaves the rest alone', () => {
  install();
  applyFleetDraftPatch({ goal: 'Upgrade nginx', targetKind: 'group', groupPath: 'prod/web' });
  const steps = getFleetDraftSnapshot().draft.steps;

  applyFleetDraftPatch({ goal: 'Rotate the CA' });
  const state = getFleetDraftSnapshot();
  assert.equal(state.draft.goal, 'Rotate the CA');
  assert.equal(state.draft.groupPath, 'prod/web');
  assert.equal(state.draft.steps, steps);
});

test('the target is resolved in the scope the operator is in', () => {
  install();
  setFleetDraftScope('prod');
  applyFleetDraftPatch({ targetKind: 'group', groupPath: 'prod' });

  // The whole `prod` environment: `prod/web` and `prod/db`.
  assert.deepEqual(getFleetDraftSnapshot().hostIds, ['h1', 'h2', 'h3']);
});

test('another scope resolves the rule in that scope', () => {
  install();
  setFleetDraftScope('staging');
  applyFleetDraftPatch({ targetKind: 'group', groupPath: 'staging' });

  // The panel resolves it the same way, so the card cannot count machines the
  // panel would refuse to release.
  assert.deepEqual(getFleetDraftSnapshot().hostIds, ['h4']);
});

test('a target outside the scope resolves to nothing, as it does in the panel', () => {
  install();
  setFleetDraftScope('staging');
  applyFleetDraftPatch({ targetKind: 'group', groupPath: 'prod' });

  assert.deepEqual(getFleetDraftSnapshot().hostIds, []);
  const state = getFleetDraftSnapshot();
  assert.equal(state.ready, false);
  assert.equal(state.errors.some(error => error.code === 'target-required'), true);
});

test('the draft is ready once it names a goal, a target and a step', () => {
  install();
  applyFleetDraftPatch({ goal: 'Upgrade nginx', targetKind: 'group', groupPath: 'prod/web' });
  // A fresh draft holds one blank step, and a blank step is a broken pipeline.
  assert.equal(getFleetDraftSnapshot().ready, false);

  applyFleetDraftPatch({
    steps: current => current.map(step => ({
      ...step,
      title: 'Upgrade nginx',
      command: 'apt-get install -y nginx',
    })),
  });
  const state = getFleetDraftSnapshot();
  assert.equal(state.hasContent, true);
  assert.equal(state.ready, true);
  assert.deepEqual(state.errors, []);
  assert.equal(state.summary.hostCount, 2);
});

test('the steps are summarized as the scheduler would walk them', () => {
  install();
  applyFleetDraftPatch({ goal: 'Upgrade nginx', targetKind: 'group', groupPath: 'prod/web' });
  applyFleetDraftPatch({
    steps: current => current.map(step => ({
      ...step,
      title: 'Upgrade nginx',
      command: 'apt-get install -y nginx',
      strategy: 'batch',
      batchSize: 1,
      canaryHostIds: ['h1'],
    })),
  });

  const [shape] = getFleetDraftSnapshot().summary.steps;
  assert.equal(shape.hostCount, 2);
  assert.equal(shape.strategy, 'batch');
  assert.equal(shape.batchCount, 2);
  assert.deepEqual(shape.canaryLabels, ['h1']);
});

test('a release marker hides the draft from the conversation until it is edited', () => {
  install();
  applyFleetDraftPatch({ goal: 'Upgrade nginx', targetKind: 'group', groupPath: 'prod/web' });
  assert.equal(getFleetDraftSnapshot().releasedAt, null);

  markFleetDraftReleased();
  const released = getFleetDraftSnapshot();
  assert.notEqual(released.releasedAt, null);
  assert.equal(released.hasContent, true);

  // An edit is a new draft, and it comes back.
  applyFleetDraftPatch({ goal: 'Upgrade nginx to 1.25' });
  assert.equal(getFleetDraftSnapshot().releasedAt, null);
});

test('marking a draft released twice keeps the first moment', () => {
  install();
  markFleetDraftReleased();
  const first = getFleetDraftSnapshot().releasedAt;
  markFleetDraftReleased();
  assert.equal(getFleetDraftSnapshot().releasedAt, first);
});

test('resetting throws the draft away', () => {
  install();
  applyFleetDraftPatch({ goal: 'Upgrade nginx', targetKind: 'group', groupPath: 'prod/web' });
  resetFleetDraft();

  const state = getFleetDraftSnapshot();
  assert.equal(state.draft.goal, '');
  assert.equal(state.draft.groupPath, '');
  assert.equal(state.hasContent, false);
});

test('a store with no vault does not throw', () => {
  _resetFleetDraftStoreForTests();
  applyFleetDraftPatch({ goal: 'Upgrade nginx', targetKind: 'group', groupPath: 'prod/web' });

  const state = getFleetDraftSnapshot();
  assert.deepEqual(state.hostIds, []);
  assert.equal(state.ready, false);
});

test('subscribers are told when the draft changes, and stop when they leave', () => {
  install();
  let calls = 0;
  const unsubscribe = subscribeFleetDraft(() => { calls += 1; });

  applyFleetDraftPatch({ goal: 'Upgrade nginx' });
  assert.equal(calls, 1);

  unsubscribe();
  applyFleetDraftPatch({ goal: 'Rotate the CA' });
  assert.equal(calls, 1);
});
