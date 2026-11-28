/**
 * Decides what letting go of a node means.
 *
 * One gesture has two possible outcomes and they are not interchangeable:
 * dropping a machine inside a group container is a real change to `host.group`,
 * while dropping it anywhere else only moves the drawing. That decision is the
 * whole safety story of the canvas, so it lives here as a pure function rather
 * than inside a pointer handler, where it could not be tested.
 */

export type GroupDropRect = {
  /** Topology node id of the container. */
  id: string;
  groupPath: string;
  x: number;
  y: number;
  width: number;
  height: number;
};

export type DraggedTopologyNode = {
  id: string;
  kind: 'group' | 'host' | 'subnet' | 'proxy';
  label: string;
  hostId?: string;
  groupPath?: string;
  /** Absolute centre, in canvas coordinates. */
  centerX: number;
  centerY: number;
};

export type PendingGroupMove = {
  hostIds: string[];
  labels: string[];
  groupPath: string;
};

const depthOf = (groupPath: string): number => groupPath.split('/').filter(Boolean).length;

const contains = (rect: GroupDropRect, x: number, y: number): boolean =>
  x >= rect.x && x <= rect.x + rect.width && y >= rect.y && y <= rect.y + rect.height;

/**
 * The innermost container under a point. Containers nest, so a point inside
 * `prod/web` is also inside `prod`; the machine belongs to the deepest one,
 * which is the same rule the topology deriver uses when it parents a node.
 * Ties (two containers of equal depth overlapping) go to the smaller box, since
 * that is the one the operator can see.
 */
export function deepestGroupAt(
  groups: readonly GroupDropRect[],
  point: { x: number; y: number },
): GroupDropRect | null {
  let best: GroupDropRect | null = null;
  for (const rect of groups) {
    if (!contains(rect, point.x, point.y)) continue;
    if (!best) {
      best = rect;
      continue;
    }
    const depth = depthOf(rect.groupPath);
    const bestDepth = depthOf(best.groupPath);
    if (depth > bestDepth) {
      best = rect;
    } else if (depth === bestDepth && rect.width * rect.height < best.width * best.height) {
      best = rect;
    }
  }
  return best;
}

/**
 * Turn a finished node drag into either a membership change or nothing at all.
 *
 * Returns null -- meaning "this was just tidying the picture" -- whenever the
 * drop cannot mean exactly one unambiguous move: a non-host was dragged, the
 * machines landed in different containers, or every machine is already where it
 * was dropped.
 */
export function planGroupMove(
  dragged: readonly DraggedTopologyNode[],
  groups: readonly GroupDropRect[],
): PendingGroupMove | null {
  const hosts = dragged.filter((node): node is DraggedTopologyNode & { hostId: string } => (
    node.kind === 'host' && Boolean(node.hostId)
  ));
  if (!hosts.length) return null;

  let target: GroupDropRect | null = null;
  const moving: { hostId: string; label: string }[] = [];

  for (const host of hosts) {
    const landing = deepestGroupAt(groups, { x: host.centerX, y: host.centerY });
    if (!landing) return null;
    if (!target) target = landing;
    else if (target.id !== landing.id) return null;
    if (host.groupPath === landing.groupPath) continue;
    moving.push({ hostId: host.hostId, label: host.label });
  }

  if (!target || !moving.length) return null;
  return {
    hostIds: moving.map((entry) => entry.hostId),
    labels: moving.map((entry) => entry.label),
    groupPath: target.groupPath,
  };
}

export type NodeDragOutcome =
  /** The gesture only moved the drawing. */
  | { kind: 'repositioned'; positions: Record<string, { x: number; y: number }> }
  /** The gesture asked for machines to be re-homed. Nothing has been moved. */
  | { kind: 'group-move'; move: PendingGroupMove };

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
  groups: readonly GroupDropRect[];
  /** Where each dragged node came to rest, keyed by topology node id. */
  positions: Readonly<Record<string, { x: number; y: number }>>;
  canMoveHosts: boolean;
}): NodeDragOutcome {
  const move = input.canMoveHosts ? planGroupMove(input.dragged, input.groups) : null;
  if (move) return { kind: 'group-move', move };
  return { kind: 'repositioned', positions: { ...input.positions } };
}
