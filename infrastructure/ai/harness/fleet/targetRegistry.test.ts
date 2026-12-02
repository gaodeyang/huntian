import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetFleetTargetResolverForTests,
  buildFleetTargets,
  buildFleetTargetsByIds,
  getFleetTargetIdResolver,
  getFleetTargetResolver,
  resolveFleetTargets,
  resolveFleetTargetsByIds,
  setFleetTargetIdResolver,
  setFleetTargetResolver,
} from './targetRegistry';

const HOSTS = [
  { id: 'web-1', label: 'web-1', hostname: '10.0.0.10', group: 'prod/web' },
  { id: 'api-1', label: 'api-1', hostname: '10.0.0.11', group: 'prod/web/api' },
  { id: 'db-1', label: 'db-1', hostname: '10.0.0.20', group: 'prod/db' },
  { id: 'solo', label: 'solo', hostname: '10.0.0.30' },
];

test('a group resolves to its members and its nested groups', () => {
  const targets = buildFleetTargets(HOSTS, 'prod/web');
  assert.deepEqual(targets.map(target => target.hostId), ['web-1', 'api-1']);
  assert.equal(targets[0].groupPath, 'prod/web');
  assert.equal(targets[0].label, 'web-1');
  assert.equal(targets[0].hostname, '10.0.0.10');
});

test('a nested group resolves only to itself', () => {
  assert.deepEqual(
    buildFleetTargets(HOSTS, 'prod/web/api').map(target => target.hostId),
    ['api-1'],
  );
});

test('the group path is normalized before matching', () => {
  assert.deepEqual(
    buildFleetTargets(HOSTS, ' prod\\web ').map(target => target.hostId),
    ['web-1', 'api-1'],
  );
});

test('an empty group path resolves to nothing', () => {
  assert.deepEqual(buildFleetTargets(HOSTS, ''), []);
  assert.deepEqual(buildFleetTargets(HOSTS, '   '), []);
});

test('a host without a group never joins a group target', () => {
  assert.ok(!buildFleetTargets(HOSTS, 'prod').some(target => target.hostId === 'solo'));
});

test('the registry hands the group to the registered resolver', () => {
  _resetFleetTargetResolverForTests();
  try {
    assert.equal(getFleetTargetResolver(), undefined);
    assert.deepEqual(resolveFleetTargets('prod/web'), []);

    setFleetTargetResolver(group => buildFleetTargets(HOSTS, group));
    assert.ok(getFleetTargetResolver());
    assert.deepEqual(
      resolveFleetTargets('prod/web').map(target => target.hostId),
      ['web-1', 'api-1'],
    );
  } finally {
    _resetFleetTargetResolverForTests();
  }
});

test('a frozen list of machines keeps the order it was composed in', () => {
  // The order is the order the release names its machines in, and the approval
  // card shows them in that order.
  const targets = buildFleetTargetsByIds(HOSTS, ['db-1', 'web-1']);
  assert.deepEqual(targets.map(target => target.hostId), ['db-1', 'web-1']);
  assert.equal(targets[0].groupPath, 'prod/db');
  assert.equal(targets[0].label, 'db-1');
});

test('a machine the vault no longer has is left out rather than invented', () => {
  const targets = buildFleetTargetsByIds(HOSTS, ['web-1', 'gone']);
  assert.deepEqual(targets.map(target => target.hostId), ['web-1']);
});

test('a machine with no group is still a target', () => {
  const targets = buildFleetTargetsByIds(HOSTS, ['solo']);
  assert.equal(targets.length, 1);
  assert.equal(targets[0].groupPath, undefined);
  assert.equal(targets[0].hostname, '10.0.0.30');
});

test('the registry hands a frozen list to the registered resolver', () => {
  _resetFleetTargetResolverForTests();
  try {
    assert.equal(getFleetTargetIdResolver(), undefined);
    assert.deepEqual(resolveFleetTargetsByIds(['web-1']), []);

    setFleetTargetIdResolver(hostIds => buildFleetTargetsByIds(HOSTS, hostIds));
    assert.ok(getFleetTargetIdResolver());
    assert.deepEqual(
      resolveFleetTargetsByIds(['web-1', 'db-1']).map(target => target.hostId),
      ['web-1', 'db-1'],
    );
  } finally {
    _resetFleetTargetResolverForTests();
  }
});
