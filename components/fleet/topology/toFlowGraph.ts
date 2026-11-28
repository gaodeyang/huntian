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
import type { LaidOutTopologyNode } from '../../../domain/fleetTopologyLayout';
import { hostMatchesGroupPath } from '../../../domain/selectHostSelection';
import type { FleetHostStatus } from '../../../infrastructure/ai/harness/fleet/types';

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
};

export type GroupNodeData = {
  groupPath: string;
  label: string;
  /** Hosts in this group and every group beneath it. */
  hostCount: number;
  collapsed: boolean;
};

export type InfraNodeData = {
  kind: 'subnet' | 'proxy';
  label: string;
};

export type HostFlowNode = Node<HostNodeData, 'host'>;
export type GroupFlowNode = Node<GroupNodeData, 'group'>;
export type SubnetFlowNode = Node<InfraNodeData, 'subnet'>;
export type ProxyFlowNode = Node<InfraNodeData, 'proxy'>;
export type TopologyFlowNode = HostFlowNode | GroupFlowNode | SubnetFlowNode | ProxyFlowNode;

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

export type FlowGraphInput = {
  nodes: readonly LaidOutTopologyNode[];
  edges: readonly TopologyEdge[];
  issues?: readonly TopologyIssue[];
  collapsedGroups?: readonly string[];
  selectedHostIds?: ReadonlySet<string>;
  statusFor?: (hostId: string) => FleetHostStatus | undefined;
};

export type FlowGraph = {
  nodes: TopologyFlowNode[];
  edges: Edge[];
};

/** A collapsed container stops showing its members, so it stops needing room. */
const COLLAPSED_GROUP_SIZE = { width: 220, height: 56 };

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
} as const satisfies Record<Exclude<TopologyEdge['kind'], 'contains'>, Partial<Edge>>;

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
  edges,
  issues = [],
  collapsedGroups = [],
  selectedHostIds,
  statusFor,
}: FlowGraphInput): FlowGraph {
  const collapsed = new Set(collapsedGroups);

  const brokenHostIds = new Set<string>();
  for (const issue of issues) {
    brokenHostIds.add(issue.hostId);
    brokenHostIds.add(issue.relatedId);
  }

  const hostCountByGroup = new Map<string, number>();
  for (const node of nodes) {
    if (node.kind !== 'host' || !node.groupPath) continue;
    for (const path of ancestorPaths(node.groupPath)) {
      hostCountByGroup.set(path, (hostCountByGroup.get(path) ?? 0) + 1);
    }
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
        selectable: true,
        data: {
          groupPath,
          label: node.label,
          hostCount: hostCountByGroup.get(groupPath) ?? 0,
          collapsed: isCollapsed,
        },
      });
      continue;
    }

    if (node.kind === 'host') {
      const hostId = node.hostId ?? node.id;
      const status = statusFor?.(hostId);
      flowNodes.push({
        id: node.id,
        type: 'host',
        position: node.position,
        ...(node.parentId ? { parentId: node.parentId } : {}),
        ...sizeOf(node.width, node.height),
        selectable: true,
        ...(selectedHostIds?.has(hostId) ? { selected: true } : {}),
        data: {
          hostId,
          label: node.label,
          ...(node.address ? { address: node.address } : {}),
          ...(node.groupPath ? { groupPath: node.groupPath } : {}),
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
      selectable: false,
      data: { kind: node.kind, label: node.label },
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
