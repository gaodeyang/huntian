/**
 * Maps a laid-out topology onto the graph the canvas renders.
 *
 * This is the only place that knows both shapes, which keeps the canvas itself
 * thin: everything here is synchronous and pure, so the collapse rule, the
 * hidden-descendant rule and the per-kind edge styling are all testable without
 * mounting a canvas that needs real measurements to draw anything.
 */

import { MarkerType, type Edge } from '@xyflow/react';
import type { Node } from '@xyflow/react';

import type { TopologyEdge, TopologyIssue } from '../../../domain/fleetTopology';
import type {
  LaidOutTopologyNode,
  LaidOutTopologyRegion,
} from '../../../domain/fleetTopologyLayout';
import { hostMatchesGroupPath } from '../../../domain/selectHostSelection';
import type { FleetHostStatus } from '../../../infrastructure/ai/harness/fleet/types';

/** A cluster a machine belongs to, with the colour the cluster is drawn in. */
export type HostClusterBadge = {
  clusterId: string;
  label: string;
  color: string;
};

export type HostNodeData = {
  hostId: string;
  label: string;
  address?: string;
  groupPath?: string;
  status?: FleetHostStatus;
  /** This node was placed by hand, so auto-layout will not move it. */
  pinned: boolean;
  /** Its jump chain has a problem the operator should look at. */
  broken: boolean;
  /** The clusters this machine belongs to; the card shows a colour for each. */
  clusters: HostClusterBadge[];
  /** The labels the machine carries, its own and its groups'. */
  tags: string[];
};

export type GroupNodeData = {
  groupPath: string;
  label: string;
  /** Hosts in this group and every group beneath it. */
  hostCount: number;
  collapsed: boolean;
  /** The group's own labels. */
  tags: string[];
};

export type RegionNodeData = {
  clusterId: string;
  label: string;
  /** The region's colour: the same on every drawing, for the same cluster. */
  color: string;
  /** The group that owns the cluster; the container it is drawn inside. */
  groupPath: string;
  /** The machines drawn inside this region. */
  memberCount: number;
};

export type InfraNodeData = {
  kind: 'subnet' | 'proxy';
  label: string;
};

export type HostFlowNode = Node<HostNodeData, 'host'>;
export type GroupFlowNode = Node<GroupNodeData, 'group'>;
export type RegionFlowNode = Node<RegionNodeData, 'region'>;
export type SubnetFlowNode = Node<InfraNodeData, 'subnet'>;
export type ProxyFlowNode = Node<InfraNodeData, 'proxy'>;
export type TopologyFlowNode =
  | HostFlowNode
  | GroupFlowNode
  | RegionFlowNode
  | SubnetFlowNode
  | ProxyFlowNode;

/**
 * This project compiles without `strictNullChecks`, which makes `undefined
 * extends NodeType` true for every node type and collapses React Flow's `type`
 * discriminant to plain `string`. Comparing `node.type` therefore narrows
 * nothing; these guards do.
 */
export const isHostFlowNode = (node: TopologyFlowNode): node is HostFlowNode =>
  node.type === 'host';

export const isGroupFlowNode = (node: TopologyFlowNode): node is GroupFlowNode =>
  node.type === 'group';

export const isRegionFlowNode = (node: TopologyFlowNode): node is RegionFlowNode =>
  node.type === 'region';

export type FlowGraphInput = {
  nodes: readonly LaidOutTopologyNode[];
  regions: readonly LaidOutTopologyRegion[];
  edges: readonly TopologyEdge[];
  issues?: readonly TopologyIssue[];
  collapsedGroups?: readonly string[];
  statusFor?: (hostId: string) => FleetHostStatus | undefined;
};

export type FlowGraph = {
  nodes: TopologyFlowNode[];
  edges: Edge[];
};

/** A collapsed container stops showing its members, so it stops needing room. */
const COLLAPSED_GROUP_SIZE = { width: 220, height: 56 };

/**
 * The order the picture is painted in.
 *
 * A cluster is an outline *under* the machines it covers and a group box under
 * both, so no box ever hides a machine. React Flow lifts a child above its
 * parent when the child's number is not higher, so the numbers are spaced far
 * enough apart that a nested group cannot climb past a machine.
 */
const Z_GROUP = 0;
const Z_REGION = 50;
const Z_MACHINE = 100;

/**
 * React Flow measures a node from its rendered content, but a container has no
 * content to measure -- its children are positioned absolutely inside it -- so
 * the laid-out size has to be stated twice: as `style`, which sizes the DOM
 * wrapper, and as `width`/`height`, which is the fallback `nodeToRect` uses for
 * fitView and box-selection bounds before the first measurement lands.
 */
const sizeOf = (width: number, height: number) => ({
  style: { width, height },
  width,
  height,
});

const EDGE_PRESENTATION = {
  'jumps-through': {
    style: { stroke: '#3b82f6', strokeWidth: 1.5 },
    markerEnd: { type: MarkerType.ArrowClosed, color: '#3b82f6', width: 14, height: 14 },
  },
  'via-proxy': {
    style: { stroke: '#8b5cf6', strokeWidth: 1.25, strokeDasharray: '6 3' },
    markerEnd: { type: MarkerType.ArrowClosed, color: '#8b5cf6', width: 12, height: 12 },
  },
  'same-subnet': {
    style: { stroke: '#64748b', strokeWidth: 1, strokeDasharray: '2 3', opacity: 0.65 },
  },
} as const satisfies Record<
  Exclude<TopologyEdge['kind'], 'contains'>,
  Partial<Edge>
>;

/** Every ancestor of a slash path, deepest last: `a/b/c` -> a, a/b, a/b/c. */
function ancestorPaths(groupPath: string): string[] {
  const parts = groupPath.split('/').filter(Boolean);
  const paths: string[] = [];
  for (let depth = 1; depth <= parts.length; depth += 1) {
    paths.push(parts.slice(0, depth).join('/'));
  }
  return paths;
}

export function toFlowGraph({
  nodes,
  regions,
  edges,
  issues = [],
  collapsedGroups = [],
  statusFor,
}: FlowGraphInput): FlowGraph {
  const collapsed = new Set(collapsedGroups);

  const brokenHostIds = new Set<string>();
  for (const issue of issues) {
    brokenHostIds.add(issue.hostId);
    brokenHostIds.add(issue.relatedId);
  }

  // The count is of machines, not of nodes: a container that said "12 hosts"
  // while showing 13 boxes would be counting something the operator cannot see.
  const hostsByGroup = new Map<string, Set<string>>();
  for (const node of nodes) {
    if (node.kind !== 'host' || !node.groupPath) continue;
    const hostId = node.hostId ?? node.id;
    for (const path of ancestorPaths(node.groupPath)) {
      const machines = hostsByGroup.get(path);
      if (machines) machines.add(hostId);
      else hostsByGroup.set(path, new Set([hostId]));
    }
  }

  const regionByClusterId = new Map(regions.map(region => [region.clusterId, region]));

  // The group a cluster is drawn in. A cluster whose group is not on screen has
  // nowhere to sit, so it is not drawn either.
  const groupIdByPath = new Map<string, string>();
  for (const node of nodes) {
    if (node.kind !== 'group' || !node.groupPath) continue;
    groupIdByPath.set(node.groupPath, node.id);
  }

  // Collapsing a group hides the whole subtree, not just its direct members:
  // leaving a nested group floating outside its hidden parent would be a picture
  // of a cluster that does not exist.
  const hiddenByCollapse = (node: LaidOutTopologyNode): boolean => {
    if (collapsed.size === 0) return false;
    if (node.kind === 'subnet' || node.kind === 'proxy') return false;
    const { groupPath } = node;
    if (!groupPath) return false;
    for (const path of collapsed) {
      if (node.kind === 'group' && groupPath === path) continue;
      if (hostMatchesGroupPath({ group: groupPath }, path)) return true;
    }
    return false;
  };

  const visible = new Set<string>();
  for (const node of nodes) {
    if (!hiddenByCollapse(node)) visible.add(node.id);
  }

  const flowNodes: TopologyFlowNode[] = [];

  for (const node of nodes) {
    if (!visible.has(node.id)) continue;

    if (node.kind === 'group') {
      const groupPath = node.groupPath ?? '';
      const isCollapsed = collapsed.has(groupPath);
      flowNodes.push({
        id: node.id,
        type: 'group',
        position: node.position,
        ...(node.parentId ? { parentId: node.parentId } : {}),
        ...sizeOf(
          isCollapsed ? COLLAPSED_GROUP_SIZE.width : node.width,
          isCollapsed ? COLLAPSED_GROUP_SIZE.height : node.height,
        ),
        zIndex: Z_GROUP,
        selectable: true,
        data: {
          groupPath,
          label: node.label,
          hostCount: hostsByGroup.get(groupPath)?.size ?? 0,
          collapsed: isCollapsed,
          tags: node.tags ?? [],
        },
      });
      continue;
    }

    if (node.kind === 'host') {
      const hostId = node.hostId ?? node.id;
      const status = statusFor?.(hostId);
      const clusters: HostClusterBadge[] = [];
      for (const clusterId of node.clusterIds ?? []) {
        const region = regionByClusterId.get(clusterId);
        if (!region) continue;
        clusters.push({ clusterId, label: region.label, color: region.color });
      }
      flowNodes.push({
        id: node.id,
        type: 'host',
        position: node.position,
        ...(node.parentId ? { parentId: node.parentId } : {}),
        ...sizeOf(node.width, node.height),
        zIndex: Z_MACHINE,
        selectable: true,
        data: {
          hostId,
          label: node.label,
          ...(node.address ? { address: node.address } : {}),
          ...(node.groupPath ? { groupPath: node.groupPath } : {}),
          clusters,
          tags: node.tags ?? [],
          ...(status ? { status } : {}),
          pinned: node.pinned,
          broken: brokenHostIds.has(hostId),
        },
      });
      continue;
    }

    flowNodes.push({
      id: node.id,
      type: node.kind,
      position: node.position,
      ...sizeOf(node.width, node.height),
      zIndex: Z_MACHINE,
      selectable: false,
      data: { kind: node.kind, label: node.label },
    });
  }

  // The clusters come after the groups and before the machines they cover, so
  // the outline is painted over the group box and under the cards.
  for (const region of regions) {
    const owner = groupIdByPath.get(region.groupPath);
    if (!owner) continue;
    // A cluster of a collapsed group has no members on screen, so its outline
    // would be a box around nothing.
    if (collapsed.has(region.groupPath)) continue;
    flowNodes.push({
      id: region.id,
      type: 'region',
      position: region.position,
      parentId: owner,
      ...sizeOf(region.width, region.height),
      zIndex: Z_REGION,
      selectable: true,
      data: {
        clusterId: region.clusterId,
        label: region.label,
        color: region.color,
        groupPath: region.groupPath,
        memberCount: region.hostIds.length,
      },
    });
  }

  const flowEdges: Edge[] = [];
  for (const edge of edges) {
    // Containment is drawn as nesting: a host already sits inside its group's
    // box, so an edge between them would only scribble inside the container.
    if (edge.kind === 'contains') continue;
    if (!visible.has(edge.source) || !visible.has(edge.target)) continue;
    flowEdges.push({
      id: edge.id,
      source: edge.source,
      target: edge.target,
      type: 'smoothstep',
      ...EDGE_PRESENTATION[edge.kind],
    });
  }

  return { nodes: flowNodes, edges: flowEdges };
}
