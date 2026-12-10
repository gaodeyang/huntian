import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetFleetDraftStoreForTests,
  applyFleetDraftPatch,
  getFleetDraftSnapshot,
  setFleetDraftContext,
} from './fleetDraftStore';
import { createFleetDraftAccess } from './fleetDraftAccess';
import type { Host } from '../../domain/models';

function host(id: string, label: string, group?: string): Host {
  return {
    id,
    label,
    hostname: `10.0.0.${id.slice(1)}`,
    username: 'root',
    ...(group ? { group } : {}),
    tags: [],
    os: 'linux',
  } as unknown as Host;
}

const HOSTS: Host[] = [
  host('h1', 'web-01', 'prod/web'),
  host('h2', 'web-02', 'prod/web'),
  host('h3', 'db-01', 'prod/db'),
];

function install(): void {
  _resetFleetDraftStoreForTests();
  setFleetDraftContext({ hosts: HOSTS, customGroups: ['prod/web', 'prod/db'], groupConfigs: [] });
}

function access() {
  return createFleetDraftAccess();
}

/** A draft the operator would recognise: a goal, a target and one command. */
function compose(): void {
  applyFleetDraftPatch({ goal: 'Upgrade nginx to 1.25', targetKind: 'group', groupPath: 'prod/web' });
  applyFleetDraftPatch({
    steps: current => current.map(step => ({
      ...step,
      title: 'Upgrade nginx to 1.25',
      command: 'apt-get install -y nginx=1.25.*',
    })),
  });
}

test('the draft is read as the goal, the target and the steps', () => {
  install();
  compose();

  const view = access().get()!;
  assert.equal(view.goal, 'Upgrade nginx to 1.25');
  assert.equal(view.targetKind, 'group');
  assert.equal(view.targetLabel, 'prod/web');
  assert.deepEqual(view.hostIds, ['h1', 'h2']);
  assert.equal(view.hostCount, 2);
  assert.equal(view.steps.length, 1);
  assert.equal(view.steps[0].number, 1);
  assert.equal(view.steps[0].title, 'Upgrade nginx to 1.25');
  assert.equal(view.steps[0].command, 'apt-get install -y nginx=1.25.*');
  assert.equal(view.ready, true);
  assert.deepEqual(view.issues, []);
});

test('a patch that names the goal leaves the steps alone', () => {
  install();
  compose();

  const result = access().set({ goal: 'Rotate the CA' });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.view.goal, 'Rotate the CA');
  assert.equal(result.view.steps.length, 1);
  assert.equal(result.view.steps[0].command, 'apt-get install -y nginx=1.25.*');
  assert.deepEqual(result.view.hostIds, ['h1', 'h2']);
});

test('changing the kind of rule clears the rule it replaces', () => {
  install();
  compose();

  const result = access().set({ targetKind: 'cluster', clusterId: 'cluster-1' });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.view.targetKind, 'cluster');
  assert.equal(result.view.targetLabel, 'cluster-1');
  // The group path belonged to the rule that was replaced.
  assert.deepEqual(result.view.hostIds, []);
});

test('the target is changed by its own fields', () => {
  install();
  compose();

  const result = access().set({ targetKind: 'group', groupPath: 'prod/db' });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.view.targetLabel, 'prod/db');
  assert.deepEqual(result.view.hostIds, ['h3']);
  // The steps are still there: a target change is not a new release.
  assert.equal(result.view.steps.length, 1);
});

test('a host id the vault does not have is refused, and nothing is applied', () => {
  install();
  compose();

  const result = access().set({ targetKind: 'hosts', hostIds: ['h1', 'h9'] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /h9/);

  // The draft is untouched: a refused patch changes nothing.
  const view = access().get()!;
  assert.equal(view.targetKind, 'group');
  assert.equal(view.targetLabel, 'prod/web');
});

test('a canary the vault does not have is refused', () => {
  install();
  compose();

  const result = access().set({
    steps: [{
      title: 'Upgrade nginx to 1.25',
      command: 'apt-get install -y nginx=1.25.*',
      strategy: 'batch',
      batchSize: 1,
      canaryHostIds: ['h7'],
    }],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /Step 1/);
  assert.match(result.error, /h7/);
});

test('a gate that probes nothing is refused', () => {
  install();
  compose();

  const result = access().set({
    steps: [{ title: 'Upgrade nginx', command: 'apt-get install -y nginx', gateKind: 'command' }],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /gate/i);
});

test('the steps replace the pipeline as a whole', () => {
  install();
  compose();

  const result = access().set({
    steps: [
      { title: 'Stop nginx', command: 'systemctl stop nginx' },
      { title: 'Start nginx', command: 'systemctl start nginx', dependsOn: [1] },
    ],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.view.steps.length, 2);
  assert.equal(result.view.steps[0].title, 'Stop nginx');
  assert.equal(result.view.steps[1].title, 'Start nginx');
  // The dependency is named by position and becomes the step it points at.
  assert.deepEqual(result.view.steps[1].dependsOn, [1]);
});

test('an incomplete draft is accepted, and the verdict says what is missing', () => {
  install();

  const result = access().set({ goal: 'Upgrade nginx to 1.25' });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.equal(result.view.ready, false);
  assert.ok(result.view.issues.some(issue => issue.code === 'target-required'));
});

test('a patch that names nothing is refused', () => {
  install();
  compose();

  const result = access().set({});
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.error, /nothing/i);
});

test('the draft the agent changes is the draft the panel shows', () => {
  install();
  compose();

  access().set({ goal: 'Rotate the CA', targetKind: 'group', groupPath: 'prod/db' });

  // One draft, one truth: the store the panel reads is the store the agent
  // wrote.
  const state = getFleetDraftSnapshot();
  assert.equal(state.draft.goal, 'Rotate the CA');
  assert.equal(state.draft.groupPath, 'prod/db');
  assert.deepEqual(state.hostIds, ['h3']);
});
