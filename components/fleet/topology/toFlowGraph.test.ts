import test from 'node:test';
import assert from 'node:assert/strict';

import type { TopologyEdge, TopologyIssue } from '../../../domain/fleetTopology';
import type {
  LaidOutTopologyNode,
  LaidOutTopologyRegion,
} from '../../../domain/fleetTopologyLayout';
import { toFlowGraph, type GroupFlowNode, type HostFlowNode, type RegionFlowNode } from './toFlowGraph';

const laid = (
  id: string,
  overrides: Partial<LaidOutTopologyNode> = {},
): LaidOutTopologyNode => ({
  id,
  kind: 'host',
  label: id,
  width: 200,
  height: 60,
  position: { x: 0, y: 0 },
  pinned: false,
  ...overrides,
});

const region = (
  id: string,
  overrides: Partial<LaidOutTopologyRegion> = {},
): LaidOutTopologyRegion => ({
  id,
  kind: 'cluster',
  label: id,
  clusterId: id.replace(/^cluster:/, ''),
  groupPath: 'prod',
  hostIds: [],
  color: '#3b82f6',
  position: { x: 0, y: 0 },
  width: 240,
  height: 96,
  ...overrides,
});

const edge = (id: string, kind: TopologyEdge['kind'], source: string, target: string): TopologyEdge => ({
  id,
  kind,
  source,
  target,
});

const issue = (hostId: string, relatedId: string): TopologyIssue => ({
  key: `${hostId}:${relatedId}`,
  hostId,
  relatedId,
  kind: 'jump-missing',
  message: 'missing',
});

const host = (graph: ReturnType<typeof toFlowGraph>, id: string) =>
  graph.nodes.find((node): node is HostFlowNode => node.id === id);

const group = (graph: ReturnType<typeof toFlowGraph>, id: string) =>
  graph.nodes.find((node): node is GroupFlowNode => node.id === id);

const cluster = (graph: ReturnType<typeof toFlowGraph>, id: string) =>
  graph.nodes.find((node): node is RegionFlowNode => node.id === id);

test('a laid-out node keeps its type, parent and size', () => {
  const { nodes } = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod', width: 260, height: 180 }),
      laid('host:a', { hostId: 'a', parentId: 'group:prod', groupPath: 'prod', position: { x: 20, y: 40 } }),
    ],
    regions: [],
    edges: [],
  });

  const hostA = nodes.find((node) => node.id === 'host:a');
  assert.equal(hostA?.type, 'host');
  assert.equal(hostA?.parentId, 'group:prod');
  assert.deepEqual(hostA?.position, { x: 20, y: 40 });
  // The size is stated twice on purpose: `style` sizes the DOM wrapper,
  // `width`/`height` is the fallback the bounds math reads before measuring.
  assert.deepEqual((hostA as { style?: unknown })?.style, { width: 200, height: 60 });
  assert.equal(hostA?.width, 200);
  assert.equal(hostA?.height, 60);
});

test('containment is drawn as nesting, never as an edge', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', parentId: 'group:prod', groupPath: 'prod' }),
      laid('host:b', { hostId: 'b', parentId: 'group:prod', groupPath: 'prod' }),
    ],
    regions: [],
    edges: [
      edge('c1', 'contains', 'group:prod', 'host:a'),
      edge('c2', 'contains', 'group:prod', 'host:b'),
      edge('j1', 'jumps-through', 'host:a', 'host:b'),
    ],
  });

  assert.deepEqual(graph.edges.map((entry) => entry.id), ['j1']);
});

test('each edge kind carries its own presentation', () => {
  const nodes = [laid('host:a', { hostId: 'a' }), laid('host:b', { hostId: 'b' }), laid('proxy:1', { kind: 'proxy' })];
  const graph = toFlowGraph({
    nodes,
    regions: [],
    edges: [
      edge('j', 'jumps-through', 'host:a', 'host:b'),
      edge('p', 'via-proxy', 'host:a', 'proxy:1'),
      edge('s', 'same-subnet', 'host:a', 'host:b'),
    ],
  });

  assert.deepEqual(graph.edges.map((entry) => entry.type), ['smoothstep', 'smoothstep', 'smoothstep']);
  const [jump, proxy, subnet] = graph.edges;
  assert.equal((jump?.style as { stroke: string }).stroke, '#3b82f6');
  assert.ok(jump?.markerEnd);
  assert.equal((proxy?.style as { stroke: string }).stroke, '#8b5cf6');
  assert.equal((subnet?.style as { strokeDasharray: string }).strokeDasharray, '2 3');
  assert.equal(subnet?.markerEnd, undefined);
});

test('a group counts the hosts in every group beneath it', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('group:prod/web', { kind: 'group', groupPath: 'prod/web', parentId: 'group:prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod/web', parentId: 'group:prod/web' }),
      laid('host:b', { hostId: 'b', groupPath: 'prod/db', parentId: 'group:prod' }),
      laid('host:c', { hostId: 'c', groupPath: 'staging' }),
    ],
    regions: [],
    edges: [],
  });

  assert.equal(group(graph, 'group:prod')?.data.hostCount, 2);
  assert.equal(group(graph, 'group:prod/web')?.data.hostCount, 1);
});

test('collapsing a group hides the whole subtree but keeps the group itself', () => {
  const nodes = [
    laid('group:prod', { kind: 'group', groupPath: 'prod', width: 400, height: 300 }),
    laid('group:prod/web', { kind: 'group', groupPath: 'prod/web', parentId: 'group:prod' }),
    laid('host:a', { hostId: 'a', groupPath: 'prod/web', parentId: 'group:prod/web' }),
    laid('host:b', { hostId: 'b', groupPath: 'prod/db', parentId: 'group:prod' }),
    laid('host:c', { hostId: 'c', groupPath: 'staging' }),
  ];

  const graph = toFlowGraph({ nodes, regions: [], edges: [], collapsedGroups: ['prod'] });

  assert.deepEqual(
    graph.nodes.map((node) => node.id).sort(),
    ['group:prod', 'host:c'],
  );
  const collapsed = group(graph, 'group:prod');
  assert.equal(collapsed?.data.collapsed, true);
  assert.equal(collapsed?.width, 220);
  assert.equal(collapsed?.height, 56);
  assert.deepEqual((collapsed as { style?: unknown })?.style, { width: 220, height: 56 });
});

test('infrastructure stays visible when everything around it is collapsed', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod', parentId: 'group:prod' }),
      laid('subnet:1', { kind: 'subnet' }),
      laid('proxy:1', { kind: 'proxy' }),
    ],
    regions: [],
    edges: [],
    collapsedGroups: ['prod'],
  });

  const ids = graph.nodes.map((node) => node.id);
  assert.ok(ids.includes('subnet:1'));
  assert.ok(ids.includes('proxy:1'));
});

test('an edge to a hidden node is dropped rather than left dangling', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod', parentId: 'group:prod' }),
      laid('host:b', { hostId: 'b', groupPath: 'staging' }),
    ],
    regions: [],
    edges: [edge('j', 'jumps-through', 'host:b', 'host:a')],
    collapsedGroups: ['prod'],
  });

  assert.deepEqual(graph.edges, []);
});

test('a broken jump chain flags the machine, matched by host id not node id', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a' }), laid('host:b', { hostId: 'b' })],
    regions: [],
    edges: [],
    issues: [issue('a', 'ghost')],
  });

  assert.equal(host(graph, 'host:a')?.data.broken, true);
  assert.equal(host(graph, 'host:b')?.data.broken, false);
});

test('the rollout status reaches the node through the injected lookup', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a' }), laid('host:b', { hostId: 'b' })],
    regions: [],
    edges: [],
    statusFor: (hostId) => (hostId === 'a' ? 'failed' : undefined),
  });

  assert.equal(host(graph, 'host:a')?.data.status, 'failed');
  assert.equal(host(graph, 'host:b')?.data.status, undefined);
});

test('infrastructure nodes are not selectable', () => {
  const graph = toFlowGraph({
    nodes: [laid('subnet:1', { kind: 'subnet' }), laid('host:a', { hostId: 'a' })],
    regions: [],
    edges: [],
  });

  assert.equal(graph.nodes.find((node) => node.id === 'subnet:1')?.selectable, false);
  assert.equal(graph.nodes.find((node) => node.id === 'host:a')?.selectable, true);
});

test('an empty layout maps to an empty graph rather than throwing', () => {
  assert.deepEqual(toFlowGraph({ nodes: [], regions: [], edges: [] }), { nodes: [], edges: [] });
});

test('a cluster is a region drawn inside the group that owns it', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod', width: 260, height: 180 }),
      laid('host:a', { hostId: 'a', groupPath: 'prod', parentId: 'group:prod' }),
    ],
    regions: [region('cluster:c1', { label: 'frontend', hostIds: ['a'] })],
    edges: [],
  });

  const box = cluster(graph, 'cluster:c1');
  assert.equal(box?.type, 'region');
  assert.equal(box?.parentId, 'group:prod');
  assert.equal(box?.data.clusterId, 'c1');
  assert.equal(box?.data.label, 'frontend');
  assert.equal(box?.data.groupPath, 'prod');
  assert.equal(box?.data.memberCount, 1);
});

test('the region is painted over the group box and under the machines', () => {
  // A box that covers a card hides the card, so the order has to be stated.
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod', parentId: 'group:prod' }),
    ],
    regions: [region('cluster:c1', { hostIds: ['a'] })],
    edges: [],
  });

  const groupZ = group(graph, 'group:prod')?.zIndex ?? 0;
  const regionZ = cluster(graph, 'cluster:c1')?.zIndex ?? 0;
  const machineZ = host(graph, 'host:a')?.zIndex ?? 0;
  assert.ok(groupZ < regionZ, `the group is at ${groupZ} and the region at ${regionZ}`);
  assert.ok(regionZ < machineZ, `the region is at ${regionZ} and the machine at ${machineZ}`);
});

test('a machine carries the clusters it belongs to, each with its colour', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod', parentId: 'group:prod', clusterIds: ['c1', 'c2'] }),
    ],
    regions: [
      region('cluster:c1', { label: 'frontend', color: '#111111', hostIds: ['a'] }),
      region('cluster:c2', { label: 'eu', color: '#222222', hostIds: ['a'] }),
    ],
    edges: [],
  });

  assert.deepEqual(host(graph, 'host:a')?.data.clusters, [
    { clusterId: 'c1', label: 'frontend', color: '#111111' },
    { clusterId: 'c2', label: 'eu', color: '#222222' },
  ]);
});

test('a machine whose cluster is not on screen carries no membership', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a', clusterIds: ['c1'] })],
    regions: [],
    edges: [],
  });

  assert.deepEqual(host(graph, 'host:a')?.data.clusters, []);
});

test('a cluster whose group is not on screen is not drawn', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a', groupPath: 'prod' })],
    regions: [region('cluster:c1', { groupPath: 'staging', hostIds: ['a'] })],
    edges: [],
  });

  assert.deepEqual(graph.nodes.map((node) => node.id), ['host:a']);
});

test('a cluster of a collapsed group is not drawn', () => {
  // The group holds no machines on screen, so its outline would frame nothing.
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod', parentId: 'group:prod' }),
    ],
    regions: [region('cluster:c1', { hostIds: ['a'] })],
    edges: [],
    collapsedGroups: ['prod'],
  });

  assert.deepEqual(graph.nodes.map((node) => node.id), ['group:prod']);
});

test('the labels on a machine reach the node', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a', tags: ['edge', 'prod'] })],
    regions: [],
    edges: [],
  });

  assert.deepEqual(host(graph, 'host:a')?.data.tags, ['edge', 'prod']);
});
