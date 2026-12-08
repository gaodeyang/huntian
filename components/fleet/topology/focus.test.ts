import test from 'node:test';
import assert from 'node:assert/strict';

import type { TopologyIssue, TopologyNode, TopologyRegion } from '../../../domain/fleetTopology';
import { focusCounts, focusTopology, type FocusInput } from './focus';

const groupNode = (groupPath: string, overrides: Partial<TopologyNode> = {}): TopologyNode => ({
  id: `group:${groupPath}`,
  kind: 'group',
  label: groupPath,
  groupPath,
  ...overrides,
});

const hostNode = (id: string, overrides: Partial<TopologyNode> = {}): TopologyNode => ({
  id: `host:${id}`,
  kind: 'host',
  label: id,
  hostId: id,
  ...overrides,
});

const region = (clusterId: string, groupPath: string, hostIds: string[]): TopologyRegion => ({
  id: `cluster:${clusterId}`,
  kind: 'cluster',
  label: clusterId,
  clusterId,
  groupPath,
  hostIds,
  color: '#3b82f6',
});

const issue = (hostId: string): TopologyIssue => ({
  key: `${hostId}:ghost`,
  hostId,
  relatedId: 'ghost',
  kind: 'jump-missing',
  message: 'missing',
});

const INPUT: FocusInput = {
  nodes: [
    groupNode('prod'),
    groupNode('prod/web'),
    hostNode('a', { groupPath: 'prod/web', parentId: 'group:prod/web', tags: ['edge'] }),
    hostNode('b', { groupPath: 'prod', parentId: 'group:prod' }),
    hostNode('loose'),
    hostNode('broken', { groupPath: 'prod' }),
    { id: 'subnet:10.0.0.0/24', kind: 'subnet', label: '10.0.0.0/24' },
  ],
  regions: [region('c1', 'prod', ['a', 'b'])],
  issues: [issue('broken')],
};

const idsOf = (nodes: readonly TopologyNode[]) => nodes.map(node => node.id).sort();

test('the full picture is everything', () => {
  const focused = focusTopology('all', INPUT);

  assert.deepEqual(idsOf(focused.nodes), idsOf(INPUT.nodes));
  assert.deepEqual(focused.regions, INPUT.regions);
});

test('the grouping question keeps the machines that are in a group', () => {
  const focused = focusTopology('groups', INPUT);

  // The loose machine is not in a group, so it is not part of this picture.
  assert.deepEqual(idsOf(focused.nodes), [
    'group:prod', 'group:prod/web', 'host:a', 'host:b', 'host:broken',
  ]);
});

test('the grouping question keeps every group, even the empty ones', () => {
  const focused = focusTopology('groups', {
    ...INPUT,
    nodes: [...INPUT.nodes, groupNode('staging')],
  });

  assert.ok(idsOf(focused.nodes).includes('group:staging'));
});

test('the cluster question keeps the machines in a cluster and the region', () => {
  const focused = focusTopology('clusters', INPUT);

  assert.deepEqual(idsOf(focused.nodes), ['group:prod', 'group:prod/web', 'host:a', 'host:b']);
  assert.deepEqual(focused.regions.map(entry => entry.clusterId), ['c1']);
});

test('the label question keeps the machines that carry a label', () => {
  const focused = focusTopology('tags', INPUT);

  assert.deepEqual(idsOf(focused.nodes), ['group:prod', 'group:prod/web', 'host:a']);
});

test('the broken question keeps the machines whose jump chain is broken', () => {
  const focused = focusTopology('issues', INPUT);

  assert.deepEqual(idsOf(focused.nodes), ['group:prod', 'host:broken']);
});

test('the infrastructure belongs to the whole fleet, not to one question', () => {
  // A /24 or an egress proxy that crosses group boundaries is exactly what an
  // operator needs to see, so it is not hidden by narrowing the picture.
  for (const focus of ['groups', 'clusters', 'tags', 'issues'] as const) {
    const focused = focusTopology(focus, INPUT);
    assert.ok(
      !idsOf(focused.nodes).includes('subnet:10.0.0.0/24'),
      `${focus} kept the subnet`,
    );
  }
});

test('the counts answer the questions the rail asks', () => {
  const counts = focusCounts(INPUT);

  assert.equal(counts.hosts, 4);
  assert.equal(counts.groups, 2);
  assert.equal(counts.clusters, 1);
  assert.equal(counts.tags, 1);
  assert.equal(counts.issues, 1);
});

test('the counts of a tag are of distinct labels, not of the machines wearing them', () => {
  const counts = focusCounts({
    nodes: [
      hostNode('a', { tags: ['edge', 'prod'] }),
      hostNode('b', { tags: ['edge'] }),
    ],
    regions: [],
    issues: [],
  });

  assert.equal(counts.tags, 2);
});
