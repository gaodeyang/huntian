import type { TopologyNode, TopologyRegion } from './fleetTopology';

export type TopologyPosition = { x: number; y: number };

export type TopologyNodeSize = { width: number; height: number };

export type LaidOutTopologyNode = TopologyNode & TopologyNodeSize & {
  /**
   * Where the node sits, relative to the container it is in.
   *
   * Relative, because that is what a container means: a machine's place is a
   * place inside its group, so moving the group carries the machine with it.
   */
  position: TopologyPosition;
  /** True when an operator placed this node, so auto-layout must not move it. */
  pinned: boolean;
};

export type LaidOutTopologyRegion = TopologyRegion & TopologyNodeSize & {
  /** Where the region sits, relative to the group that owns the cluster. */
  position: TopologyPosition;
};

export type LaidOutTopology = {
  nodes: LaidOutTopologyNode[];
  regions: LaidOutTopologyRegion[];
};

export type PackTopologyInput = {
  nodes: readonly TopologyNode[];
  regions: readonly TopologyRegion[];
};

/**
 * The size of the things on the canvas.
 *
 * A machine card carries a status dot, a name, an address and its tags, so it
 * is wide enough to hold a name and an address side by side and tall enough for
 * a row of tags under them.
 */
const HOST_SIZE: TopologyNodeSize = { width: 176, height: 68 };
const SUBNET_SIZE: TopologyNodeSize = { width: 132, height: 34 };
const PROXY_SIZE: TopologyNodeSize = { width: 160, height: 34 };

/** The strip at the top of a group box: its name, its count and its tags. */
const GROUP_HEADER_HEIGHT = 26;
const GROUP_PADDING = { left: 12, right: 12, top: 8, bottom: 12 };
/** The room between two things inside a group. */
const CHILD_GAP = 12;
/** The room between two things at the top level of the picture. */
const ROOT_GAP = 44;
/** The room between one band of the picture and the next. */
const BAND_GAP = 56;
/** How many machines sit side by side inside a group before the grid wraps. */
const MAX_GROUP_COLUMNS = 4;
/** How many sit side by side in the open, where there is no box around them. */
const MAX_ROOT_COLUMNS = 8;
/** The room between a cluster region and the machines it covers. */
const REGION_PADDING = 10;
/** The smallest a group box can be, so an empty one is still a box. */
const MIN_GROUP_SIZE: TopologyNodeSize = { width: 160, height: 56 };

const sizeOfKind = (kind: TopologyNode['kind']): TopologyNodeSize => {
  if (kind === 'host') return HOST_SIZE;
  if (kind === 'subnet') return SUBNET_SIZE;
  if (kind === 'proxy') return PROXY_SIZE;
  return MIN_GROUP_SIZE;
};

type GridItem = { id: string; width: number; height: number };

type GridLayout = {
  width: number;
  height: number;
  positions: Map<string, TopologyPosition>;
};

/**
 * How many things sit side by side.
 *
 * The square root keeps a box roughly as wide as it is tall, which is what a
 * group of four or nine machines should look like: a block an operator can take
 * in at a glance rather than a strip they have to scroll along.
 */
function columnsFor(count: number, max: number): number {
  if (count <= 1) return 1;
  return Math.min(max, Math.max(1, Math.ceil(Math.sqrt(count))));
}

/**
 * Lay the items out on a grid, filling it row by row.
 *
 * Each column is as wide as its widest item and each row as tall as its
 * tallest, so a row of equal cards comes out even and a row with one long box
 * in it does not squash the rest.
 */
function gridLayout(items: readonly GridItem[], maxColumns: number, gap: number): GridLayout {
  const positions = new Map<string, TopologyPosition>();
  if (!items.length) return { width: 0, height: 0, positions };

  const columns = columnsFor(items.length, maxColumns);
  const rows = Math.ceil(items.length / columns);

  const columnWidths = new Array<number>(columns).fill(0);
  const rowHeights = new Array<number>(rows).fill(0);
  items.forEach((item, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    columnWidths[column] = Math.max(columnWidths[column], item.width);
    rowHeights[row] = Math.max(rowHeights[row], item.height);
  });

  const columnOffsets: number[] = [];
  let x = 0;
  for (const width of columnWidths) {
    columnOffsets.push(x);
    x += width + gap;
  }
  const rowOffsets: number[] = [];
  let y = 0;
  for (const height of rowHeights) {
    rowOffsets.push(y);
    y += height + gap;
  }

  items.forEach((item, index) => {
    const column = index % columns;
    const row = Math.floor(index / columns);
    positions.set(item.id, { x: columnOffsets[column], y: rowOffsets[row] });
  });

  return {
    width: x - gap,
    height: y - gap,
    positions,
  };
}

/** The absolute position of every node, walking up the container chain. */
function absolutePositions(
  nodes: readonly LaidOutTopologyNode[],
): Map<string, TopologyPosition> {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const absolute = new Map<string, TopologyPosition>();

  const resolve = (node: LaidOutTopologyNode): TopologyPosition => {
    const known = absolute.get(node.id);
    if (known) return known;
    const own = node.position;
    const parent = node.parentId ? byId.get(node.parentId) : undefined;
    const origin = parent ? resolve(parent) : { x: 0, y: 0 };
    const resolved = { x: origin.x + own.x, y: origin.y + own.y };
    absolute.set(node.id, resolved);
    return resolved;
  };

  for (const node of nodes) resolve(node);
  return absolute;
}

/** The children of every container, in the order the nodes were declared. */
function childrenByParent(
  nodes: readonly LaidOutTopologyNode[],
): Map<string, LaidOutTopologyNode[]> {
  const byId = new Set(nodes.map((node) => node.id));
  const children = new Map<string, LaidOutTopologyNode[]>();
  for (const node of nodes) {
    if (!node.parentId || !byId.has(node.parentId)) continue;
    const siblings = children.get(node.parentId);
    if (siblings) siblings.push(node);
    else children.set(node.parentId, [node]);
  }
  return children;
}

/**
 * The box of a cluster: the machines it holds, plus a little room.
 *
 * A cluster with no machine on screen is not drawn: a region around nothing is
 * a label floating in the picture.
 */
function regionBoxes(
  regions: readonly TopologyRegion[],
  nodes: readonly LaidOutTopologyNode[],
  absolute: ReadonlyMap<string, TopologyPosition>,
): LaidOutTopologyRegion[] {
  const hostsById = new Map(
    nodes.filter((node) => node.kind === 'host').map((node) => [node.hostId ?? node.id, node]),
  );

  const laidOut: LaidOutTopologyRegion[] = [];
  for (const region of regions) {
    const members = region.hostIds
      .map(hostId => hostsById.get(hostId))
      .filter((node): node is LaidOutTopologyNode => Boolean(node));
    if (!members.length) continue;

    let left = Number.POSITIVE_INFINITY;
    let top = Number.POSITIVE_INFINITY;
    let right = Number.NEGATIVE_INFINITY;
    let bottom = Number.NEGATIVE_INFINITY;
    for (const member of members) {
      const origin = absolute.get(member.id) ?? { x: 0, y: 0 };
      left = Math.min(left, origin.x);
      top = Math.min(top, origin.y);
      right = Math.max(right, origin.x + member.width);
      bottom = Math.max(bottom, origin.y + member.height);
    }

    laidOut.push({
      ...region,
      position: { x: left - REGION_PADDING, y: top - REGION_PADDING },
      width: right - left + REGION_PADDING * 2,
      height: bottom - top + REGION_PADDING * 2,
    });
  }
  return laidOut;
}

/**
 * Lay the topology out as boxes.
 *
 * The picture is a set of containers: a group is a box, and the machines in it
 * sit on a grid inside it. Nothing here is "optimal" in the sense a layout
 * engine means it -- it is a packing, so the same vault always draws the same
 * picture, and a group of nineteen machines stays a box an operator can read
 * instead of a four-thousand-pixel strip.
 */
export function packTopology({ nodes, regions }: PackTopologyInput): LaidOutTopology {
  const laidOut: LaidOutTopologyNode[] = nodes.map((node) => ({
    ...node,
    width: node.kind === 'group' ? MIN_GROUP_SIZE.width : sizeOfKind(node.kind).width,
    height: node.kind === 'group' ? MIN_GROUP_SIZE.height : sizeOfKind(node.kind).height,
    position: { x: 0, y: 0 },
    pinned: false,
  }));

  const byId = new Map(laidOut.map((node) => [node.id, node]));
  const children = childrenByParent(laidOut);

  /** How deep a container sits, so the inside of a box is sized before its face. */
  const depthOf = (node: LaidOutTopologyNode): number => {
    let depth = 0;
    let current = node.parentId ? byId.get(node.parentId) : undefined;
    while (current && depth <= laidOut.length) {
      depth += 1;
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return depth;
  };

  const groups = laidOut
    .filter((node) => node.kind === 'group')
    .sort((a, b) => depthOf(b) - depthOf(a));

  // The size of every container, from the inside out.
  for (const group of groups) {
    const items: GridItem[] = (children.get(group.id) ?? []).map((child) => ({
      id: child.id,
      width: child.width,
      height: child.height,
    }));
    const grid = gridLayout(items, MAX_GROUP_COLUMNS, CHILD_GAP);
    group.width = Math.max(
      MIN_GROUP_SIZE.width,
      GROUP_PADDING.left + grid.width + GROUP_PADDING.right,
    );
    group.height = Math.max(
      MIN_GROUP_SIZE.height,
      GROUP_HEADER_HEIGHT + GROUP_PADDING.top + grid.height + GROUP_PADDING.bottom,
    );
  }

  // The place of everything, from the outside in.
  const place = (parentId: string | undefined, origin: TopologyPosition): void => {
    const kids = parentId ? (children.get(parentId) ?? []) : laidOut.filter((node) => !node.parentId);
    const items: GridItem[] = kids.map((child) => ({
      id: child.id,
      width: child.width,
      height: child.height,
    }));
    const grid = gridLayout(items, parentId ? MAX_GROUP_COLUMNS : MAX_ROOT_COLUMNS, CHILD_GAP);
    const offsetX = origin.x + GROUP_PADDING.left;
    const offsetY = origin.y + GROUP_HEADER_HEIGHT + GROUP_PADDING.top;

    for (const child of kids) {
      const spot = grid.positions.get(child.id) ?? { x: 0, y: 0 };
      const absolute = { x: offsetX + spot.x, y: offsetY + spot.y };
      child.position = parentId
        ? { x: absolute.x - origin.x, y: absolute.y - origin.y }
        : absolute;
      if (child.kind === 'group') place(child.id, absolute);
    }
  };

  // The top level is three bands: the groups that own the picture, the machines
  // that belong to no group at all, and the infrastructure they share.
  const rootGroups = laidOut.filter((node) => node.kind === 'group' && !node.parentId);
  const rootHosts = laidOut.filter((node) => node.kind === 'host' && !node.parentId);
  const rootInfra = laidOut.filter(
    (node) => (node.kind === 'subnet' || node.kind === 'proxy') && !node.parentId,
  );

  const bandGrid = (band: readonly LaidOutTopologyNode[], origin: TopologyPosition): number => {
    const items: GridItem[] = band.map((node) => ({
      id: node.id,
      width: node.width,
      height: node.height,
    }));
    const grid = gridLayout(items, MAX_ROOT_COLUMNS, CHILD_GAP);
    band.forEach((node) => {
      const spot = grid.positions.get(node.id) ?? { x: 0, y: 0 };
      node.position = { x: origin.x + spot.x, y: origin.y + spot.y };
    });
    return grid.height;
  };

  let cursor = { x: 0, y: 0 };
  if (rootGroups.length) {
    const grid = gridLayout(
      rootGroups.map((node) => ({ id: node.id, width: node.width, height: node.height })),
      MAX_ROOT_COLUMNS,
      ROOT_GAP,
    );
    for (const group of rootGroups) {
      const spot = grid.positions.get(group.id) ?? { x: 0, y: 0 };
      group.position = { x: cursor.x + spot.x, y: cursor.y + spot.y };
      place(group.id, group.position);
    }
    cursor = { x: cursor.x, y: cursor.y + grid.height + BAND_GAP };
  }
  if (rootHosts.length) {
    cursor = { x: cursor.x, y: cursor.y + bandGrid(rootHosts, cursor) + BAND_GAP };
  }
  if (rootInfra.length) {
    bandGrid(rootInfra, cursor);
  }

  const absolute = absolutePositions(laidOut);
  const originByGroupPath = new Map<string, TopologyPosition>();
  for (const group of groups) {
    if (!group.groupPath) continue;
    originByGroupPath.set(group.groupPath, absolute.get(group.id) ?? { x: 0, y: 0 });
  }

  return {
    nodes: laidOut,
    regions: regionBoxes(regions, laidOut, absolute).map((region) => {
      const origin = originByGroupPath.get(region.groupPath) ?? { x: 0, y: 0 };
      return {
        ...region,
        position: { x: region.position.x - origin.x, y: region.position.y - origin.y },
      };
    }),
  };
}

/**
 * Overlay saved coordinates on a packed layout.
 *
 * Split out from `packTopology` because the two have very different costs: the
 * packing is a burst of work worth a few hundred milliseconds on a large vault,
 * while dropping a node is a per-gesture update. Running the whole layout again
 * on every drag would make the canvas feel like it was fighting the operator,
 * so a drag only re-runs this.
 */
export function applySavedPositions(
  base: LaidOutTopology,
  savedPositions: Readonly<Record<string, TopologyPosition>> = {},
): LaidOutTopology {
  const nodes: LaidOutTopologyNode[] = base.nodes.map((node) => {
    const saved = savedPositions[node.id];
    const pinned = isFinitePosition(saved);
    return pinned
      ? { ...node, position: { x: saved.x, y: saved.y }, pinned: true }
      : { ...node, pinned: false };
  });

  growGroupsToContainChildren(nodes);

  const absolute = absolutePositions(nodes);
  const groups = nodes.filter((node) => node.kind === 'group');
  const originByGroupPath = new Map<string, TopologyPosition>();
  for (const group of groups) {
    if (!group.groupPath) continue;
    originByGroupPath.set(group.groupPath, absolute.get(group.id) ?? { x: 0, y: 0 });
  }

  return {
    nodes,
    regions: regionBoxes(base.regions, nodes, absolute).map((region) => {
      const origin = originByGroupPath.get(region.groupPath) ?? { x: 0, y: 0 };
      return {
        ...region,
        position: { x: region.position.x - origin.x, y: region.position.y - origin.y },
      };
    }),
  };
}

function isFinitePosition(
  value: TopologyPosition | undefined,
): value is TopologyPosition {
  return Boolean(value) && Number.isFinite(value.x) && Number.isFinite(value.y);
}

/**
 * Grow the containers until they hold their children.
 *
 * The packing already sized a container around the children it placed, so this
 * only does work when a pinned child was dragged somewhere the container no
 * longer covers. A child dragged to negative coordinates is left overflowing
 * rather than shifting its siblings: moving pinned nodes to tidy the graph is
 * exactly the surprise an operator who placed them by hand does not want.
 */
function growGroupsToContainChildren(nodes: LaidOutTopologyNode[]): void {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const children = childrenByParent(nodes);

  const depthOf = (node: LaidOutTopologyNode): number => {
    let depth = 0;
    let current = node.parentId ? byId.get(node.parentId) : undefined;
    while (current && depth <= nodes.length) {
      depth += 1;
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
    return depth;
  };

  const groups = nodes
    .filter((node) => node.kind === 'group' && children.has(node.id))
    .sort((a, b) => depthOf(b) - depthOf(a));

  for (const group of groups) {
    let right = 0;
    let bottom = 0;
    for (const child of children.get(group.id) ?? []) {
      right = Math.max(right, child.position.x + child.width);
      bottom = Math.max(bottom, child.position.y + child.height);
    }
    group.width = Math.max(group.width, right + GROUP_PADDING.right);
    group.height = Math.max(group.height, bottom + GROUP_PADDING.bottom);
  }
}
