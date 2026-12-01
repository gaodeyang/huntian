import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import {
  FLEET_UNGROUPED_SCOPE,
  collectScopePaths,
  collectScopePathsFromGroups,
  hostInScope,
  hostScopePath,
  hostsInScope,
  scopeContainsGroup,
  scopeCovers,
  scopeStorageKey,
  scopeView,
  topLevelGroupPath,
} from './fleetScope';
import type { Host } from './models';

const host = (id: string, group?: string): Host => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  username: 'root',
  protocol: 'ssh',
  tags: [],
  os: 'linux',
  ...(group ? { group } : {}),
});

describe('the top-level group', () => {
  it('is the first segment of the path, not the whole path', () => {
    assert.equal(topLevelGroupPath('prod'), 'prod');
    assert.equal(topLevelGroupPath('prod/web'), 'prod');
    assert.equal(topLevelGroupPath('prod/web/eu'), 'prod');
    assert.equal(topLevelGroupPath('prod/db'), 'prod');
    assert.equal(topLevelGroupPath('staging/web'), 'staging');
  });

  it('tolerates the slashes and spaces a hand-edited path carries', () => {
    assert.equal(topLevelGroupPath(' prod / web '), 'prod');
    assert.equal(topLevelGroupPath('prod\\web'), 'prod');
  });

  it('is empty for a machine with no group', () => {
    assert.equal(topLevelGroupPath(''), FLEET_UNGROUPED_SCOPE);
    assert.equal(topLevelGroupPath('   '), FLEET_UNGROUPED_SCOPE);
    assert.equal(topLevelGroupPath(undefined), FLEET_UNGROUPED_SCOPE);
    assert.equal(topLevelGroupPath(null), FLEET_UNGROUPED_SCOPE);
  });
});

describe('the scope of a machine', () => {
  it('follows the machine into its environment', () => {
    assert.equal(hostScopePath(host('h1', 'prod/web')), 'prod');
    assert.equal(hostScopePath(host('h2')), FLEET_UNGROUPED_SCOPE);
  });

  it('holds only the machines of its own environment', () => {
    const hosts = [host('h1', 'prod/web'), host('h2', 'staging'), host('h3')];
    assert.deepEqual(hostsInScope(hosts, 'prod').map(entry => entry.id), ['h1']);
    assert.deepEqual(hostsInScope(hosts, 'staging').map(entry => entry.id), ['h2']);
    assert.deepEqual(hostsInScope(hosts, FLEET_UNGROUPED_SCOPE).map(entry => entry.id), ['h3']);
  });

  it('answers membership one machine at a time', () => {
    assert.equal(hostInScope(host('h1', 'prod/web'), 'prod'), true);
    assert.equal(hostInScope(host('h1', 'prod/web'), 'staging'), false);
  });
});

describe('what a scope contains', () => {
  it('holds every group nested under it', () => {
    assert.equal(scopeContainsGroup('prod', 'prod'), true);
    assert.equal(scopeContainsGroup('prod', 'prod/web'), true);
    assert.equal(scopeContainsGroup('prod', 'prod/web/eu'), true);
    assert.equal(scopeContainsGroup('prod', 'production'), false);
    assert.equal(scopeContainsGroup('prod', 'staging/web'), false);
  });

  it('does not let the ungrouped scope swallow every other one', () => {
    assert.equal(scopeContainsGroup(FLEET_UNGROUPED_SCOPE, FLEET_UNGROUPED_SCOPE), true);
    assert.equal(scopeContainsGroup(FLEET_UNGROUPED_SCOPE, 'prod'), false);
  });
});

describe('the scopes a fleet has', () => {
  it('are the environments its machines live in, ungrouped first', () => {
    const scopes = collectScopePaths([
      host('h1', 'staging/web'),
      host('h2', 'prod/web'),
      host('h3', 'prod/db'),
      host('h4'),
    ]);
    assert.deepEqual(scopes, [FLEET_UNGROUPED_SCOPE, 'prod', 'staging']);
  });

  it('can be read off the group tree instead of the machines', () => {
    assert.deepEqual(
      collectScopePathsFromGroups(['prod/web', 'prod/db', 'staging', 'infra/zone']),
      ['infra', 'prod', 'staging'],
    );
    assert.deepEqual(collectScopePathsFromGroups([]), []);
  });
});

describe('the storage key of a scope', () => {
  it('never lets two scopes share a key', () => {
    assert.notEqual(scopeStorageKey('prod'), scopeStorageKey('production'));
    assert.notEqual(scopeStorageKey('prod'), scopeStorageKey('prod web'));
    assert.notEqual(scopeStorageKey('prod'), scopeStorageKey(FLEET_UNGROUPED_SCOPE));
    // A group named like the ungrouped scope still gets its own key.
    assert.notEqual(scopeStorageKey('ungrouped'), scopeStorageKey(FLEET_UNGROUPED_SCOPE));
  });

  it('is the same for every path inside one scope', () => {
    assert.equal(scopeStorageKey('prod'), scopeStorageKey('prod/web'));
  });

  it('keeps the aggregate view clear of a group that calls itself that', () => {
    assert.notEqual(scopeStorageKey(null), scopeStorageKey('all'));
    assert.notEqual(scopeStorageKey(null), scopeStorageKey(FLEET_UNGROUPED_SCOPE));
    assert.notEqual(scopeStorageKey(null), scopeStorageKey('%all'));
  });
});

describe('the aggregate view', () => {
  it('covers every scope', () => {
    assert.equal(scopeCovers(null, 'prod'), true);
    assert.equal(scopeCovers(null, FLEET_UNGROUPED_SCOPE), true);
    assert.equal(scopeCovers(null, null), true);
  });

  it('is not covered by any one of them', () => {
    assert.equal(scopeCovers('prod', null), false);
    assert.equal(scopeCovers(FLEET_UNGROUPED_SCOPE, null), false);
  });

  it('holds every machine', () => {
    const hosts = [host('h1', 'prod/web'), host('h2', 'staging'), host('h3')];
    assert.deepEqual(hostsInScope(hosts, null).map(entry => entry.id), ['h1', 'h2', 'h3']);
    assert.equal(hostInScope(host('h1', 'prod/web'), null), true);
  });
});

describe('the picture of a scope', () => {
  const hosts = [
    host('web-1', 'prod/web'),
    host('db-1', 'prod/db'),
    host('stage-1', 'staging/web'),
    host('bastion', 'infra'),
    { ...host('behind', 'prod/ops'), hostChain: { hostIds: ['bastion'] } },
  ];
  const groups = ['prod', 'prod/web', 'prod/db', 'prod/ops', 'staging', 'staging/web', 'infra'];

  it('holds the machines of the scope and the groups they sit in', () => {
    const view = scopeView(hosts, groups, 'prod');
    assert.ok(view.hosts.some(entry => entry.id === 'web-1'));
    assert.ok(view.hosts.some(entry => entry.id === 'db-1'));
    assert.ok(!view.hosts.some(entry => entry.id === 'stage-1'));
    assert.ok(view.groupPaths.includes('prod/web'));
    assert.ok(!view.groupPaths.includes('staging/web'));
  });

  it('keeps the bastion a machine reaches, even from another environment', () => {
    const view = scopeView(hosts, groups, 'prod');
    assert.ok(view.hosts.some(entry => entry.id === 'bastion'));
    assert.ok(view.groupPaths.includes('infra'));
  });

  it('is the whole fleet in the aggregate view', () => {
    const view = scopeView(hosts, groups, null);
    assert.equal(view.hosts.length, hosts.length);
    assert.equal(view.groupPaths.length, groups.length);
  });
});
