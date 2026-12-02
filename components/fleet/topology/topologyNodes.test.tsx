import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import {
  ReactFlowProvider,
  type NodeProps,
} from '@xyflow/react';

import { I18nProvider } from '../../../application/i18n/I18nProvider';
import {
  _resetFleetTopologyStoreForTests,
  getFleetTopologySnapshot,
  setTopologyGroupCollapsed,
} from '../../../application/state/fleetTopologyStore';
import type { LaidOutTopologyNode } from '../../../domain/fleetTopologyLayout';
import ClusterNode from './ClusterNode';
import GroupNode from './GroupNode';
import HostNode from './HostNode';
import InfraNode from './InfraNode';
import {
  toFlowGraph,
  type ClusterFlowNode,
  type FlowGraphInput,
  type GroupFlowNode,
  type HostFlowNode,
  type ProxyFlowNode,
  type SubnetFlowNode,
  type TopologyFlowNode,
} from './toFlowGraph';

/**
 * The node components are fed from `toFlowGraph` output rather than from
 * hand-written fixtures, so these tests also prove the mapper produces nodes of
 * the shape the components read. React Flow only supplies the bookkeeping
 * fields below at render time; a node outside a canvas needs them filled in.
 */
const asRendered = (node: TopologyFlowNode) => ({
  ...node,
  dragging: false,
  zIndex: 0,
  selectable: true,
  deletable: false,
  selected: Boolean(node.selected),
  draggable: true,
  isConnectable: false,
  positionAbsoluteX: node.position.x,
  positionAbsoluteY: node.position.y,
});

const hostProps = (node: TopologyFlowNode): NodeProps<HostFlowNode> =>
  asRendered(node) as NodeProps<HostFlowNode>;
const groupProps = (node: TopologyFlowNode): NodeProps<GroupFlowNode> =>
  asRendered(node) as NodeProps<GroupFlowNode>;
const clusterProps = (node: TopologyFlowNode): NodeProps<ClusterFlowNode> =>
  asRendered(node) as NodeProps<ClusterFlowNode>;
const infraProps = (node: TopologyFlowNode): NodeProps<SubnetFlowNode | ProxyFlowNode> =>
  asRendered(node) as NodeProps<SubnetFlowNode | ProxyFlowNode>;

const laid = (id: string, overrides: Partial<LaidOutTopologyNode> = {}): LaidOutTopologyNode => ({
  id,
  kind: 'host',
  label: id,
  width: 200,
  height: 60,
  position: { x: 0, y: 0 },
  pinned: false,
  ...overrides,
});

function buildGraph(input: Omit<FlowGraphInput, 'nodes'> & { nodes: LaidOutTopologyNode[] }) {
  return toFlowGraph(input).nodes;
}

function pick(nodes: TopologyFlowNode[], id: string): TopologyFlowNode {
  const found = nodes.find((node) => node.id === id);
  assert.ok(found, `expected a node named ${id}`);
  return found;
}

function render(element: React.ReactElement): string {
  return renderToStaticMarkup(
    <I18nProvider locale="en">
      <ReactFlowProvider>{element}</ReactFlowProvider>
    </I18nProvider>,
  );
}

let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key: string) => store.get(key) ?? null,
      setItem: (key: string, value: string) => { store.set(key, value); },
      removeItem: (key: string) => { store.delete(key); },
      clear: () => { store.clear(); },
      key: (index: number) => [...store.keys()][index] ?? null,
      get length() { return store.size; },
    },
  });
  _resetFleetTopologyStoreForTests();
});

afterEach(() => {
  _resetFleetTopologyStoreForTests();
  Reflect.deleteProperty(globalThis, 'localStorage');
});

test('a host node shows its machine, its address and no status until one exists', () => {
  const nodes = buildGraph({
    nodes: [laid('host:a', { hostId: 'a', label: 'web-1', address: '10.0.0.5' })],
    edges: [],
  });

  const html = render(<HostNode {...hostProps(pick(nodes, 'host:a'))} />);

  assert.match(html, /data-host-id="a"/);
  assert.match(html, />web-1</);
  assert.match(html, /10\.0\.0\.5/);
  assert.doesNotMatch(html, /bg-red-600|text-red-600/);
});

test('a failed rollout turns the dot and the word red together', () => {
  const node = laid('host:a', { hostId: 'a', label: 'web-1' });

  const idle = render(<HostNode {...hostProps(pick(buildGraph({ nodes: [node], edges: [] }), 'host:a'))} />);
  const failed = render(
    <HostNode
      {...hostProps(pick(buildGraph({
        nodes: [node],
        edges: [],
        statusFor: () => 'failed',
      }), 'host:a'))}
    />,
  );

  assert.doesNotMatch(idle, /bg-red-600/);
  assert.match(failed, /bg-red-600/);
  assert.match(failed, /text-red-600/);
  assert.match(failed, />failed</);
});

test('a broken jump chain is called out on the machine it belongs to', () => {
  const node = laid('host:a', { hostId: 'a', label: 'web-1' });

  const sound = render(<HostNode {...hostProps(pick(buildGraph({ nodes: [node], edges: [] }), 'host:a'))} />);
  const broken = render(
    <HostNode
      {...hostProps(pick(buildGraph({
        nodes: [node],
        edges: [],
        issues: [{
          key: 'a:ghost',
          hostId: 'a',
          relatedId: 'ghost',
          kind: 'jump-missing',
          message: 'missing',
        }],
      }), 'host:a'))}
    />,
  );

  assert.doesNotMatch(sound, /This jump chain has a problem/);
  assert.match(broken, /This jump chain has a problem/);
});

test('a hand-placed node says so, and falls back to its group when it has no address', () => {
  const nodes = buildGraph({
    nodes: [laid('host:a', { hostId: 'a', label: 'web-1', groupPath: 'prod/web', pinned: true })],
    edges: [],
  });

  const html = render(<HostNode {...hostProps(pick(nodes, 'host:a'))} />);

  assert.match(html, /Placed by hand/);
  assert.match(html, /prod\/web/);
});

test('a group node shows its label and how many machines sit under it', () => {
  const nodes = buildGraph({
    nodes: [
      laid('group:prod', { kind: 'group', label: 'prod', groupPath: 'prod' }),
      laid('host:a', { hostId: 'a', groupPath: 'prod' }),
      laid('host:b', { hostId: 'b', groupPath: 'prod' }),
    ],
    edges: [],
  });

  const html = render(<GroupNode {...groupProps(pick(nodes, 'group:prod'))} />);

  assert.match(html, /data-group-path="prod"/);
  assert.match(html, />prod</);
  assert.match(html, /2 host\(s\)/);
  assert.match(html, /aria-expanded="true"/);
});

test('collapsing a group writes to the topology store and nowhere else', async () => {
  const nodes = buildGraph({
    nodes: [laid('group:prod', { kind: 'group', label: 'prod', groupPath: 'prod' })],
    edges: [],
  });

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <ReactFlowProvider>
          <GroupNode {...groupProps(pick(nodes, 'group:prod'))} />
        </ReactFlowProvider>
      </I18nProvider>,
    );
  });

  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, []);

  const toggle = renderer.root.findByProps({ 'data-testid': 'fleet-topology-collapse' });
  await act(async () => {
    toggle.props.onClick();
  });

  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, ['prod']);
  // Folding a container is view state. It moves no coordinate and no machine.
  assert.deepEqual(getFleetTopologySnapshot().positions, {});

  renderer.unmount();
});

test('a group that is already collapsed renders collapsed', () => {
  setTopologyGroupCollapsed('prod', true);

  const nodes = buildGraph({
    nodes: [laid('group:prod', { kind: 'group', label: 'prod', groupPath: 'prod' })],
    edges: [],
    collapsedGroups: getFleetTopologySnapshot().collapsedGroups,
  });

  const html = render(<GroupNode {...groupProps(pick(nodes, 'group:prod'))} />);

  assert.match(html, /aria-expanded="false"/);
});

test('subnets and proxies render as their own kinds, not as React Flow defaults', () => {
  const nodes = buildGraph({
    nodes: [
      laid('subnet:10.0.0.0/24', { kind: 'subnet', label: '10.0.0.0/24' }),
      laid('proxy:socks5://1.2.3.4:1080', { kind: 'proxy', label: 'socks5://1.2.3.4:1080' }),
    ],
    edges: [],
  });

  const subnet = render(<InfraNode {...infraProps(pick(nodes, 'subnet:10.0.0.0/24'))} />);
  const proxy = render(<InfraNode {...infraProps(pick(nodes, 'proxy:socks5://1.2.3.4:1080'))} />);

  assert.match(subnet, /data-node-kind="subnet"/);
  assert.match(subnet, /10\.0\.0\.0\/24/);
  assert.match(proxy, /data-node-kind="proxy"/);
  assert.match(proxy, /socks5:\/\/1\.2\.3\.4:1080/);
});

test('a machine shows the cluster it is the copy of', () => {
  const nodes = buildGraph({
    nodes: [laid('host:a@c1', {
      hostId: 'a',
      label: 'web-1',
      clusterId: 'c1',
      clusterName: 'frontend',
    })],
    edges: [],
  });

  const html = render(<HostNode {...hostProps(pick(nodes, 'host:a@c1'))} />);

  assert.match(html, /data-cluster-id="c1"/);
  assert.match(html, /frontend/);
});

test('the labels on a machine are dots, and only four of them', () => {
  // A machine can carry a dozen labels, and the picture is about the shape of
  // the fleet, not about reading every label.
  const nodes = buildGraph({
    nodes: [laid('host:a', { hostId: 'a', label: 'web-1', tags: ['a', 'b', 'c', 'd', 'e', 'f'] })],
    edges: [],
  });

  const html = render(<HostNode {...hostProps(pick(nodes, 'host:a'))} />);

  assert.equal((html.match(/data-testid="fleet-topology-tag"/g) ?? []).length, 4);
  assert.match(html, /\+2/);
});

test('a machine with no labels shows no dots', () => {
  const nodes = buildGraph({
    nodes: [laid('host:a', { hostId: 'a', label: 'web-1' })],
    edges: [],
  });

  const html = render(<HostNode {...hostProps(pick(nodes, 'host:a'))} />);

  assert.doesNotMatch(html, /fleet-topology-tag/);
});

test('a cluster node shows its name and how many machines sit in it', () => {
  const nodes = buildGraph({
    nodes: [
      laid('cluster:c1', { kind: 'cluster', label: 'frontend', groupPath: 'prod', clusterId: 'c1' }),
      laid('host:a@c1', { hostId: 'a', clusterId: 'c1', parentId: 'cluster:c1' }),
    ],
    edges: [],
  });

  const html = render(<ClusterNode {...clusterProps(pick(nodes, 'cluster:c1'))} />);

  assert.match(html, /data-node-kind="cluster"/);
  assert.match(html, /data-cluster-id="c1"/);
  assert.match(html, />frontend</);
  assert.match(html, /1 machine\(s\)/);
});

test('collapsing a cluster writes to the topology store and nowhere else', async () => {
  const nodes = buildGraph({
    nodes: [laid('cluster:c1', { kind: 'cluster', label: 'frontend', groupPath: 'prod', clusterId: 'c1' })],
    edges: [],
  });

  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <ReactFlowProvider>
          <ClusterNode {...clusterProps(pick(nodes, 'cluster:c1'))} />
        </ReactFlowProvider>
      </I18nProvider>,
    );
  });

  assert.deepEqual(getFleetTopologySnapshot().collapsedClusters, []);

  const toggle = renderer.root.findByProps({ 'data-testid': 'fleet-topology-collapse' });
  await act(async () => {
    toggle.props.onClick();
  });

  assert.deepEqual(getFleetTopologySnapshot().collapsedClusters, ['c1']);
  // Folding a box is view state. It moves no coordinate and no machine.
  assert.deepEqual(getFleetTopologySnapshot().positions, {});

  renderer.unmount();
});
