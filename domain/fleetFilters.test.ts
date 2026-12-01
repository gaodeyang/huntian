import test from 'node:test';
import assert from 'node:assert/strict';

import {
  fleetFilterOptions,
  groupPathsForHosts,
  hostTags,
  hostsMatchingFleetFilter,
} from './fleetFilters';
import type { GroupConfig, Host } from './models';

function host(id: string, group?: string, tags: string[] = []): Host {
  return {
    id,
    label: id,
    hostname: `10.0.0.${id.slice(1)}`,
    username: 'root',
    ...(group ? { group } : {}),
    tags,
    os: 'linux',
  };
}

const HOSTS: Host[] = [
  host('h1', 'prod/web', ['role=web']),
  host('h2', 'prod/web/eu', ['role=web']),
  host('h3', 'prod/db', ['role=db']),
  host('h4', 'staging/web', ['role=web']),
  host('h5', undefined, ['role=adhoc']),
];

test('the groups a machine lives in include the groups above it', () => {
  assert.deepEqual(groupPathsForHosts([host('h1', 'prod/web/eu')]), ['prod', 'prod/web', 'prod/web/eu']);
  assert.deepEqual(groupPathsForHosts([host('h5')]), []);
});

test('a group filter keeps the group and everything under it', () => {
  const kept = hostsMatchingFleetFilter(HOSTS, { kind: 'group', id: 'prod/web' }, []);
  assert.deepEqual(kept.map(entry => entry.id), ['h1', 'h2']);
});

test('a tag filter keeps the machines carrying the tag', () => {
  const kept = hostsMatchingFleetFilter(HOSTS, { kind: 'tag', id: 'role=db' }, []);
  assert.deepEqual(kept.map(entry => entry.id), ['h3']);
});

test('a tag filter counts a tag a group carries', () => {
  const groupConfigs: GroupConfig[] = [{ path: 'prod/web', tags: ['env=prod'] }];
  const kept = hostsMatchingFleetFilter(HOSTS, { kind: 'tag', id: 'env=prod' }, groupConfigs);
  assert.deepEqual(kept.map(entry => entry.id), ['h1', 'h2']);
});

test('a machine carries the tags of its own group and of the groups above it', () => {
  const groupConfigs: GroupConfig[] = [
    { path: 'prod', tags: ['env=prod'] },
    { path: 'prod/web', tags: ['tier=web'] },
  ];
  const tags = hostTags(host('h1', 'prod/web', ['own=1']), groupConfigs);
  assert.deepEqual([...tags].sort(), ['env=prod', 'own=1', 'tier=web']);
});

test('a cluster filter keeps the machines that are still members of it', () => {
  const groupConfigs: GroupConfig[] = [
    { path: 'prod/web', clusters: [{ id: 'c1', name: 'web-tier', hostIds: ['h1', 'h2', 'ghost'] }] },
  ];
  const kept = hostsMatchingFleetFilter(HOSTS, { kind: 'cluster', id: 'c1' }, groupConfigs);
  assert.deepEqual(kept.map(entry => entry.id), ['h1', 'h2']);
});

test('a cluster filter drops a machine that has moved out of the cluster group', () => {
  const groupConfigs: GroupConfig[] = [
    { path: 'prod/web', clusters: [{ id: 'c1', name: 'web-tier', hostIds: ['h1', 'h3'] }] },
  ];
  // h3 lives in prod/db, so it is no longer a member of a prod/web cluster.
  const kept = hostsMatchingFleetFilter(HOSTS, { kind: 'cluster', id: 'c1' }, groupConfigs);
  assert.deepEqual(kept.map(entry => entry.id), ['h1']);
});

test('the chips count what they select', () => {
  const groupConfigs: GroupConfig[] = [
    { path: 'prod/web', clusters: [{ id: 'c1', name: 'web-tier', hostIds: ['h1'] }] },
  ];
  const options = fleetFilterOptions(HOSTS, ['prod', 'prod/web', 'staging'], groupConfigs);
  const byKind = (kind: string) => options.filter(option => option.kind === kind);
  assert.deepEqual(byKind('group'), [
    { kind: 'group', id: 'prod', label: 'prod', count: 3 },
    { kind: 'group', id: 'prod/web', label: 'prod/web', count: 2 },
    { kind: 'group', id: 'staging', label: 'staging', count: 1 },
  ]);
  assert.deepEqual(byKind('cluster'), [
    { kind: 'cluster', id: 'c1', label: 'web-tier', count: 1 },
  ]);
  assert.deepEqual(byKind('tag'), [
    { kind: 'tag', id: 'role=adhoc', label: 'role=adhoc', count: 1 },
    { kind: 'tag', id: 'role=db', label: 'role=db', count: 1 },
    { kind: 'tag', id: 'role=web', label: 'role=web', count: 3 },
  ]);
});

test('a chip with nothing to select is not offered', () => {
  const options = fleetFilterOptions(HOSTS, ['prod', 'empty'], []);
  assert.ok(!options.some(option => option.id === 'empty'));
});
