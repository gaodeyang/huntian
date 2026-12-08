/**
 * Decides what letting go of a node means.
 *
 * One gesture has two possible outcomes and they are not interchangeable:
 * dropping a machine inside a group container is a real change to `host.group`,
 * dropping it inside a cluster container is a real change to that cluster's
 * membership, and dropping it anywhere else only moves the drawing. That
 * decision is the whole safety story of the canvas, so it lives here as a pure
 * function rather than inside a pointer handler, where it could not be tested.
 */

export type ContainerDropRect = {
  /** Topology node id of the container. */
  id: string;
  kind: 'group' | 'cluster';
  /** The group's path; for a cluster, the group that owns it. */
  groupPath: string;
  /** The cluster id, for a cluster container. */
  clusterId?: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type DraggedTopologyNode = {
  id: string;
  kind: 'group' | 'cluster' | 'host' | 'subnet' | 'proxy';
  label: string;
  hostId?: string;
  groupPath?: string;
  /** The cluster this node is, when the node is a cluster. */
  clusterId?: string;
  /** The clusters the machine belongs to, whichever copy was grabbed. */
  clusterIds?: string[];
  /** Absolute centre, in canvas coordinates. */
  centerX: number;
  centerY: number;
};

export type PendingGroupMove = {
  hostIds: string[];
  labels: string[];
  groupPath: string;
};

export type PendingClusterMove = {
  hostIds: string[];
  labels: string[];
  clusterId: string;
};

/**
 * How deep a container sits.
 *
 * A cluster is drawn inside its group, so it is one level deeper than it --
 * which is what makes it win the "innermost container" contest against the
 * group it sits in.
 */
const depthOf = (container: ContainerDropRect): number => {
  const depth = container.groupPath.split('/').filter(Boolean).length;
  return container.kind === 'cluster' ? depth + 1 : depth;
};

const contains = (rect: ContainerDropRect, x: number, y: number): boolean =>
  x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;

/**
 * The innermost container under a point. Containers nest, so a point inside
 * `prod/web` is also inside `prod`; the machine belongs to the deepest one,
 * which is the same rule the topology deriver uses when it parents a node.
 * Ties (two containers of equal depth overlapping) go to the smaller box, since
 * that is the one the operator can see.
 */
export function deepestContainerAt(
  containers: readonly ContainerDropRect[],
  point: { x: number; y: number },
): ContainerDropRect | null {
  let best: ContainerDropRect | null = null;
  for (const rect of containers) {
    if (!contains(rect, point.x, point.y)) continue;
    if (!best) {
      best = rect;
      continue;
    }
    const depth = depthOf(rect);
    const bestDepth = depthOf(best);
    if (depth > bestDepth) {
      best = rect;
    } else if (depth === bestDepth && rect.width * rect.height < best.width * best.height) {
      best = rect;
    }
  }
  return best;
}

/**
 * What a finished drag would change.
 *
 * `group` re-homes the machines; `cluster` adds them to a cluster. Both are
 * proposals -- nothing has been written when this is returned.
 */
export type ContainerMove =
  | { kind: 'group'; move: PendingGroupMove }
  | { kind: 'cluster'; move: PendingClusterMove };

/**
 * Turn a finished node drag into the membership change it means, if any.
 *
 * Returns null -- meaning "this was just tidying the picture" -- whenever the
 * drop cannot mean exactly one unambiguous change: a non-machine was dragged,
 * the machines landed in different containers, or every machine is already
 * where it was dropped.
 */
export function planContainerMove(
  dragged: readonly DraggedTopologyNode[],
  containers: readonly ContainerDropRect[],
): ContainerMove | null {
  const hosts = dragged.filter((node): node is DraggedTopologyNode & { hostId: string } => (
    node.kind === 'host' && Boolean(node.hostId)
  ));
  if (!hosts.length) return null;

  let target: ContainerDropRect | null = null;
  const landing: { hostId: string; label: string; node: DraggedTopologyNode }[] = [];

  for (const host of hosts) {
    const found = deepestContainerAt(containers, { x: host.centerX, y: host.centerY });
    if (!found) return null;
    if (!target) target = found;
    else if (target.id !== found.id) return null;
    landing.push({ hostId: host.hostId, label: host.label, node: host });
  }

  if (!target) return null;

  if (target.kind === 'cluster') {
    const clusterId = target.clusterId;
    if (!clusterId) return null;
    // A machine already in the cluster has nothing to be added to.
    const moving = landing.filter(entry => !(entry.node.clusterIds ?? []).includes(clusterId));
    if (!moving.length) return null;
    return {
      kind: 'cluster',
      move: {
        hostIds: moving.map(entry => entry.hostId),
        labels: moving.map(entry => entry.label),
        clusterId,
      },
    };
  }

  const moving = landing.filter(entry => entry.node.groupPath !== target.groupPath);
  if (!moving.length) return null;
  return {
    kind: 'group',
    move: {
      hostIds: moving.map(entry => entry.hostId),
      labels: moving.map(entry => entry.label),
      groupPath: target.groupPath,
    },
  };
}

export type NodeDragOutcome =
  /** The gesture only moved the drawing. */
  | { kind: 'repositioned'; positions: Record<string, { x: number; y: number }> }
  /** The gesture asked for machines to be re-homed. Nothing has been moved. */
  | { kind: 'group-move'; move: PendingGroupMove }
  /** The gesture asked for machines to join a cluster. Nothing has been moved. */
  | { kind: 'cluster-move'; move: PendingClusterMove };

/**
 * The two-drag separation, stated as a type.
 *
 * Exactly one outcome, never both: a drop that means a membership change
 * carries no coordinates, so the caller cannot also pin a machine it is about
 * to move, and a drop that means nothing carries no move, so the caller cannot
 * reach the vault while tidying the picture.
 *
 * `canMoveHosts` is false when no vault mutator reached the canvas. Then every
 * drop is tidying, because a read-only vault should not offer a door that leads
 * nowhere -- and must not silently swallow the gesture either.
 */
export function resolveNodeDrag(input: {
  dragged: readonly DraggedTopologyNode[];
  containers: readonly ContainerDropRect[];
  /** Where each dragged node came to rest, keyed by topology node id. */
  positions: Readonly<Record<string, { x: number; y: number }>>;
  canMoveHosts: boolean;
}): NodeDragOutcome {
  const move = input.canMoveHosts ? planContainerMove(input.dragged, input.containers) : null;
  if (move?.kind === 'group') return { kind: 'group-move', move: move.move };
  if (move?.kind === 'cluster') return { kind: 'cluster-move', move: move.move };
  return { kind: 'repositioned', positions: { ...input.positions } };
}
