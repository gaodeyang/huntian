import test from 'node:test';
import assert from 'node:assert/strict';

import type { TopologyEdge, TopologyIssue } from '../../../domain/fleetTopology';
import type { LaidOutTopologyNode } from '../../../domain/fleetTopologyLayout';
import { toFlowGraph, type ClusterFlowNode, type GroupFlowNode, type HostFlowNode } from './toFlowGraph';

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
  graph.nodes.find((node): node is ClusterFlowNode => node.id === id);

test('a laid-out node keeps its type, parent and size', () => {
  const { nodes } = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod', width: 260, height: 180 }),
      laid('host:a', { hostId: 'a', parentId: 'group:prod', groupPath: 'prod', position: { x: 20, y: 40 } }),
    ],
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

  const graph = toFlowGraph({ nodes, edges: [], collapsedGroups: ['prod'] });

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
    edges: [edge('j', 'jumps-through', 'host:b', 'host:a')],
    collapsedGroups: ['prod'],
  });

  assert.deepEqual(graph.edges, []);
});

test('a broken jump chain flags the machine, matched by host id not node id', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a' }), laid('host:b', { hostId: 'b' })],
    edges: [],
    issues: [issue('a', 'ghost')],
  });

  assert.equal(host(graph, 'host:a')?.data.broken, true);
  assert.equal(host(graph, 'host:b')?.data.broken, false);
});

test('the rollout status reaches the node through the injected lookup', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a' }), laid('host:b', { hostId: 'b' })],
    edges: [],
    statusFor: (hostId) => (hostId === 'a' ? 'failed' : undefined),
  });

  assert.equal(host(graph, 'host:a')?.data.status, 'failed');
  assert.equal(host(graph, 'host:b')?.data.status, undefined);
});

test('infrastructure nodes are not selectable', () => {
  const graph = toFlowGraph({
    nodes: [laid('subnet:1', { kind: 'subnet' }), laid('host:a', { hostId: 'a' })],
    edges: [],
  });

  assert.equal(graph.nodes.find((node) => node.id === 'subnet:1')?.selectable, false);
  assert.equal(graph.nodes.find((node) => node.id === 'host:a')?.selectable, true);
});

test('an empty layout maps to an empty graph rather than throwing', () => {
  assert.deepEqual(toFlowGraph({ nodes: [], edges: [] }), { nodes: [], edges: [] });
});

test('a cluster is a box inside its group, counting the machines it holds', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('group:prod', { kind: 'group', groupPath: 'prod', width: 260, height: 180 }),
      laid('cluster:c1', { kind: 'cluster', groupPath: 'prod', clusterId: 'c1', label: 'frontend', parentId: 'group:prod' }),
      laid('host:a@c1', { hostId: 'a', clusterId: 'c1', clusterName: 'frontend', groupPath: 'prod', parentId: 'cluster:c1' }),
      laid('host:b@c1', { hostId: 'b', clusterId: 'c1', clusterName: 'frontend', groupPath: 'prod', parentId: 'cluster:c1' }),
    ],
    edges: [],
  });

  const box = cluster(graph, 'cluster:c1');
  assert.equal(box?.type, 'cluster');
  assert.equal(box?.parentId, 'group:prod');
  assert.equal(box?.data.clusterId, 'c1');
  assert.equal(box?.data.label, 'frontend');
  assert.equal(box?.data.groupPath, 'prod');
  assert.equal(box?.data.memberCount, 2);
  assert.equal(box?.data.collapsed, false);
});

test('a copy of a machine says which cluster it is the copy of', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('host:a@c1', { hostId: 'a', clusterId: 'c1', clusterName: 'frontend' }),
      laid('host:a@c2', { hostId: 'a', clusterId: 'c2', clusterName: 'eu' }),
    ],
    edges: [],
  });

  assert.equal(host(graph, 'host:a@c1')?.data.clusterName, 'frontend');
  assert.equal(host(graph, 'host:a@c2')?.data.clusterName, 'eu');
  // Both copies are the same machine, so the status is looked up by host id.
  assert.equal(host(graph, 'host:a@c2')?.data.hostId, 'a');
});

test('collapsing a cluster hides its members but keeps the box', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('cluster:c1', { kind: 'cluster', clusterId: 'c1', label: 'frontend', width: 200, height: 140 }),
      laid('host:a@c1', { hostId: 'a', clusterId: 'c1', parentId: 'cluster:c1' }),
      laid('host:b', { hostId: 'b' }),
    ],
    edges: [],
    collapsedClusters: ['c1'],
  });

  assert.deepEqual(graph.nodes.map((node) => node.id).sort(), ['cluster:c1', 'host:b']);
  const box = cluster(graph, 'cluster:c1');
  assert.equal(box?.data.collapsed, true);
  assert.equal(box?.width, 180);
  assert.equal(box?.height, 44);
});

test('cluster membership is drawn as nesting, never as an edge', () => {
  const graph = toFlowGraph({
    nodes: [
      laid('cluster:c1', { kind: 'cluster', clusterId: 'c1' }),
      laid('host:a@c1', { hostId: 'a', clusterId: 'c1', parentId: 'cluster:c1' }),
      laid('host:b', { hostId: 'b' }),
    ],
    edges: [
      edge('m', 'cluster-member', 'cluster:c1', 'host:a@c1'),
      edge('j', 'jumps-through', 'host:b', 'host:a@c1'),
    ],
  });

  assert.deepEqual(graph.edges.map((entry) => entry.id), ['j']);
});

test('the labels on a machine reach the node', () => {
  const graph = toFlowGraph({
    nodes: [laid('host:a', { hostId: 'a', tags: ['edge', 'prod'] })],
    edges: [],
  });

  assert.deepEqual(host(graph, 'host:a')?.data.tags, ['edge', 'prod']);
});
