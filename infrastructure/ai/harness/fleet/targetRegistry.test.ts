import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetFleetTargetResolverForTests,
  buildFleetTargets,
  getFleetTargetResolver,
  resolveFleetTargets,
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
