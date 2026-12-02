import type { ElkNode, LayoutOptions } from 'elkjs/lib/elk.bundled.js';

import type { TopologyEdge, TopologyNode } from './fleetTopology';

export type TopologyPosition = { x: number; y: number };

export type TopologyNodeSize = { width: number; height: number };

export type TopologyLayoutGraphNode = TopologyNodeSize & {
  id: string;
  parentId?: string;
};

export type TopologyLayoutGraphEdge = {
  id: string;
  source: string;
  target: string;
};

export type TopologyLayoutGraph = {
  nodes: TopologyLayoutGraphNode[];
  edges: TopologyLayoutGraphEdge[];
};

export type TopologyLayoutPlacement = {
  position: TopologyPosition;
  /** Absent when the engine only positions and leaves sizing to the caller. */
  size?: TopologyNodeSize;
};

export type TopologyLayoutEngine = (
  graph: TopologyLayoutGraph,
) => Promise<Record<string, TopologyLayoutPlacement>>;

export type LaidOutTopologyNode = TopologyNode & TopologyNodeSize & {
  position: TopologyPosition;
  /** True when an operator placed this node, so auto-layout must not move it. */
  pinned: boolean;
};

export type AutoLayoutTopologyInput = {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  /** Overrides the per-kind defaults, e.g. once a node has been measured. */
  nodeSize?: (node: TopologyNode) => TopologyNodeSize;
  /**
   * Injected so tests never load ELK. The default pulls the bundled algorithm
   * in lazily, which keeps ~1.5 MB of compiled layout code out of every chunk
   * that does not open the fleet page.
   */
  layout?: TopologyLayoutEngine;
};

export type LayoutTopologyInput = AutoLayoutTopologyInput & {
  savedPositions?: Readonly<Record<string, TopologyPosition>>;
};

const ORIGIN: TopologyPosition = { x: 0, y: 0 };

const DEFAULT_SIZES: Record<TopologyNode['kind'], TopologyNodeSize> = {
  group: { width: 260, height: 180 },
  cluster: { width: 220, height: 140 },
  host: { width: 200, height: 78 },
  subnet: { width: 150, height: 44 },
  proxy: { width: 190, height: 48 },
};

/** Room inside a group container for its title bar and its children. */
const GROUP_PADDING = { right: 20, bottom: 20 };

const ELK_LAYOUT_OPTIONS: LayoutOptions = {
  'elk.algorithm': 'layered',
  'elk.direction': 'DOWN',
  'elk.hierarchyHandling': 'INCLUDE_CHILDREN',
  'elk.edgeRouting': 'ORTHOGONAL',
  'elk.layered.nodePlacement.strategy': 'NETWORK_SIMPLEX',
  'elk.layered.spacing.nodeNodeBetweenLayers': '72',
  'elk.spacing.nodeNode': '48',
  'elk.padding': '[top=40,left=20,bottom=20,right=20]',
};

function isFinitePosition(
  value: TopologyPosition | undefined,
): value is TopologyPosition {
  return Boolean(value) && Number.isFinite(value.x) && Number.isFinite(value.y);
}

function depthOf(nodeId: string, parentOf: Map<string, string | undefined>): number {
  let depth = 0;
  let current = parentOf.get(nodeId);
  // A cycle in parentId would otherwise spin forever on a corrupted node list.
  while (current && depth <= parentOf.size) {
    depth += 1;
    current = parentOf.get(current);
  }
  return depth;
}

/**
 * Grow the containers until they hold their children.
 *
 * ELK already sizes a container around the children it placed, so this only
 * does work when a pinned child was dragged somewhere the container no longer
 * covers. A child dragged to negative coordinates is left overflowing rather
 * than shifting its siblings: moving pinned nodes to tidy the graph is exactly
 * the surprise an operator who placed them by hand does not want.
 */
function growGroupsToContainChildren(nodes: LaidOutTopologyNode[]): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const childrenOf = new Map<string, LaidOutTopologyNode[]>();
  const parentOf = new Map<string, string | undefined>();

  for (const node of nodes) {
    parentOf.set(node.id, node.parentId);
    if (!node.parentId || !byId.has(node.parentId)) continue;
    const siblings = childrenOf.get(node.parentId);
    if (siblings) siblings.push(node);
    else childrenOf.set(node.parentId, [node]);
  }

  const groups = nodes
    .filter((node) => (node.kind === 'group' || node.kind === 'cluster') && childrenOf.has(node.id))
    .map((node) => ({ node, depth: depthOf(node.id, parentOf) }))
    // Deepest first: a parent grows to fit children whose size was just grown.
    .sort((a, b) => b.depth - a.depth);

  for (const { node } of groups) {
    let right = 0;
    let bottom = 0;
    for (const child of childrenOf.get(node.id) ?? []) {
      right = Math.max(right, child.position.x + child.width);
      bottom = Math.max(bottom, child.position.y + child.height);
    }
    node.width = Math.max(node.width, right + GROUP_PADDING.right);
    node.height = Math.max(node.height, bottom + GROUP_PADDING.bottom);
  }
}

/**
 * Position every node with the layout engine, ignoring anything the operator
 * placed. Positions are parent-relative, the same space the canvas drags in, so
 * a pinned child stays where it was put even after its group moves.
 */
export async function autoLayoutTopology({
  nodes,
  edges,
  nodeSize,
  layout = elkLayeredLayout,
}: AutoLayoutTopologyInput): Promise<LaidOutTopologyNode[]> {
  const ids = new Set(nodes.map((node) => node.id));
  const graphNodes: TopologyLayoutGraphNode[] = nodes.map((node) => ({
    id: node.id,
    ...(node.parentId && ids.has(node.parentId) ? { parentId: node.parentId } : {}),
    ...(nodeSize?.(node) ?? DEFAULT_SIZES[node.kind]),
  }));
  // A dangling edge would make the layout engine reject the whole graph, and
  // losing one edge is better than losing the picture.
  const graphEdges: TopologyLayoutGraphEdge[] = edges
    .filter((edge) => ids.has(edge.source) && ids.has(edge.target))
    .map((edge) => ({ id: edge.id, source: edge.source, target: edge.target }));

  const placements = await layout({ nodes: graphNodes, edges: graphEdges });

  return nodes.map((node) => {
    const placement = placements[node.id];
    const size = placement?.size ?? nodeSize?.(node) ?? DEFAULT_SIZES[node.kind];
    return {
      ...node,
      width: size.width,
      height: size.height,
      position: placement?.position ?? ORIGIN,
      pinned: false,
    };
  });
}

/**
 * Overlay saved coordinates on an automatic layout and refit the containers.
 *
 * Split out from `autoLayoutTopology` because the two have very different
 * costs: the engine is a burst of work worth a few hundred milliseconds on a
 * large vault, while dropping a node is a per-gesture update. Running the whole
 * layout again on every drag would make the canvas feel like it was fighting
 * the operator, so a drag only re-runs this.
 */
export function applySavedPositions(
  base: readonly LaidOutTopologyNode[],
  savedPositions: Readonly<Record<string, TopologyPosition>> = {},
): LaidOutTopologyNode[] {
  const laidOut = base.map((node) => {
    const saved = savedPositions[node.id];
    const pinned = isFinitePosition(saved);
    return pinned
      ? { ...node, position: { x: saved.x, y: saved.y }, pinned: true }
      : { ...node, pinned: false };
  });

  growGroupsToContainChildren(laidOut);
  return laidOut;
}

/** Lay a topology out from scratch: automatic placement, then saved overrides. */
export async function layoutTopology({
  savedPositions = {},
  ...auto
}: LayoutTopologyInput): Promise<LaidOutTopologyNode[]> {
  return applySavedPositions(await autoLayoutTopology(auto), savedPositions);
}

/**
 * The bundled build compiles the layout algorithms into this chunk instead of a
 * web worker, so there is no worker to terminate and `terminateWorker()` throws.
 * That also means layout runs on the calling thread: the caller keeps it off the
 * render path by awaiting it, and the canvas stays interactive because the work
 * is a single burst rather than a per-frame cost.
 */
async function elkLayeredLayout(
  graph: TopologyLayoutGraph,
): Promise<Record<string, TopologyLayoutPlacement>> {
  const { default: ElkConstructor } = await import('elkjs/lib/elk.bundled.js');
  const elk = new ElkConstructor({ defaultLayoutOptions: ELK_LAYOUT_OPTIONS });

  const ids = new Set(graph.nodes.map((node) => node.id));
  const childrenOf = new Map<string | undefined, TopologyLayoutGraphNode[]>();
  for (const node of graph.nodes) {
    const parent = node.parentId && ids.has(node.parentId) ? node.parentId : undefined;
    const siblings = childrenOf.get(parent);
    if (siblings) siblings.push(node);
    else childrenOf.set(parent, [node]);
  }

  const toElkNode = (node: TopologyLayoutGraphNode): ElkNode => {
    const children = childrenOf.get(node.id) ?? [];
    return {
      id: node.id,
      width: node.width,
      height: node.height,
      ...(children.length ? { children: children.map(toElkNode) } : {}),
    };
  };

  // Every edge hangs off the root: ELK walks down to the lowest common ancestor
  // of the endpoints itself, so a jump chain that crosses groups still routes.
  const laidOut = await elk.layout({
    id: 'fleet-topology-root',
    layoutOptions: ELK_LAYOUT_OPTIONS,
    children: (childrenOf.get(undefined) ?? []).map(toElkNode),
    edges: graph.edges.map((edge) => ({
      id: edge.id,
      sources: [edge.source],
      targets: [edge.target],
    })),
  });

  const placements: Record<string, TopologyLayoutPlacement> = {};
  const collect = (node: ElkNode) => {
    placements[node.id] = {
      position: { x: node.x ?? 0, y: node.y ?? 0 },
      size: { width: node.width ?? 0, height: node.height ?? 0 },
    };
    for (const child of node.children ?? []) collect(child);
  };
  for (const child of laidOut.children ?? []) collect(child as ElkNode);
  return placements;
}
