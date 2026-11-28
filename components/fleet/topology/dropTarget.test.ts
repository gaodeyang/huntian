import test from 'node:test';
import assert from 'node:assert/strict';

import {
  deepestGroupAt,
  planGroupMove,
  resolveNodeDrag,
  type DraggedTopologyNode,
  type GroupDropRect,
} from './dropTarget';

const rect = (
  groupPath: string,
  x: number,
  y: number,
  width: number,
  height: number,
): GroupDropRect => ({ id: `group:${groupPath}`, groupPath, x, y, width, height });

const host = (
  hostId: string,
  centerX: number,
  centerY: number,
  overrides: Partial<DraggedTopologyNode> = {},
): DraggedTopologyNode => ({
  id: `host:${hostId}`,
  kind: 'host',
  label: hostId,
  hostId,
  centerX,
  centerY,
  ...overrides,
});

// `prod` wraps `prod/web` and `prod/db`, the way ELK lays nested containers out.
const NESTED: GroupDropRect[] = [
  rect('prod', 0, 0, 1000, 800),
  rect('prod/web', 40, 60, 400, 300),
  rect('prod/db', 500, 60, 400, 300),
];

test('a point inside a nested container belongs to the deepest one', () => {
  const landing = deepestGroupAt(NESTED, { x: 100, y: 100 });
  assert.equal(landing?.groupPath, 'prod/web');
});

test('a point inside the parent but outside every child belongs to the parent', () => {
  assert.equal(deepestGroupAt(NESTED, { x: 460, y: 10 })?.groupPath, 'prod');
});

test('a point outside every container lands nowhere', () => {
  assert.equal(deepestGroupAt(NESTED, { x: 1200, y: 1200 }), null);
  assert.equal(deepestGroupAt([], { x: 10, y: 10 }), null);
});

test('container edges are inclusive, so a drop on the border still counts', () => {
  assert.equal(deepestGroupAt(NESTED, { x: 440, y: 360 })?.groupPath, 'prod/web');
});

test('two containers of equal depth resolve to the smaller, visible box', () => {
  const overlapping = [
    rect('a', 0, 0, 800, 600),
    rect('b', 100, 100, 120, 90),
  ];
  assert.equal(deepestGroupAt(overlapping, { x: 150, y: 150 })?.groupPath, 'b');
  assert.equal(deepestGroupAt(overlapping, { x: 700, y: 500 })?.groupPath, 'a');
});

test('dropping a machine into another group plans exactly that move', () => {
  const move = planGroupMove([host('web-1', 600, 200, { groupPath: 'prod/web' })], NESTED);
  assert.deepEqual(move, { hostIds: ['web-1'], labels: ['web-1'], groupPath: 'prod/db' });
});

test('the label shown in the confirmation is the one on the canvas', () => {
  const move = planGroupMove(
    [host('id-1', 600, 200, { label: 'db-replica-01', groupPath: 'prod/web' })],
    NESTED,
  );
  assert.deepEqual(move?.hostIds, ['id-1']);
  assert.deepEqual(move?.labels, ['db-replica-01']);
});

test('dropping a machine back where it already lives is not a move', () => {
  const move = planGroupMove([host('web-1', 100, 100, { groupPath: 'prod/web' })], NESTED);
  assert.equal(move, null);
});

test('a machine that belongs to no group can still be dropped into one', () => {
  const move = planGroupMove([host('loose', 600, 200)], NESTED);
  assert.deepEqual(move, { hostIds: ['loose'], labels: ['loose'], groupPath: 'prod/db' });
});

test('a box selection moves as one batch, keeping the order it was dragged in', () => {
  const move = planGroupMove([
    host('web-1', 600, 200, { groupPath: 'prod/web' }),
    host('web-2', 640, 240, { groupPath: 'prod/web' }),
    host('already-there', 660, 260, { groupPath: 'prod/db' }),
  ], NESTED);
  assert.deepEqual(move, {
    hostIds: ['web-1', 'web-2'],
    labels: ['web-1', 'web-2'],
    groupPath: 'prod/db',
  });
});

test('machines split across two containers mean nothing unambiguous, so nothing', () => {
  const move = planGroupMove([
    host('web-1', 100, 100, { groupPath: 'loose' }),
    host('web-2', 600, 200, { groupPath: 'loose' }),
  ], NESTED);
  assert.equal(move, null);
});

test('a machine dropped on empty canvas is only tidying the picture', () => {
  const move = planGroupMove([host('web-1', 5000, 5000, { groupPath: 'prod/web' })], NESTED);
  assert.equal(move, null);
});

test('dragging a container, a subnet or a proxy never re-homes anything', () => {
  const dragged: DraggedTopologyNode[] = [
    { id: 'group:prod', kind: 'group', label: 'prod', groupPath: 'prod', centerX: 600, centerY: 200 },
    { id: 'subnet:10.0.0.0/24', kind: 'subnet', label: '10.0.0.0/24', centerX: 600, centerY: 200 },
    { id: 'proxy:socks5://x', kind: 'proxy', label: 'socks5://x', centerX: 600, centerY: 200 },
  ];
  assert.equal(planGroupMove(dragged, NESTED), null);
  assert.equal(planGroupMove([], NESTED), null);
});

test('a host node carrying no host id cannot be moved, so it is skipped', () => {
  const move = planGroupMove(
    [{ id: 'host:ghost', kind: 'host', label: 'ghost', centerX: 600, centerY: 200 }],
    NESTED,
  );
  assert.equal(move, null);
});

test('infrastructure dragged along with a machine does not dilute the batch', () => {
  const move = planGroupMove([
    host('web-1', 600, 200, { groupPath: 'prod/web' }),
    { id: 'subnet:10.0.0.0/24', kind: 'subnet', label: '10.0.0.0/24', centerX: 10, centerY: 10 },
  ], NESTED);
  assert.deepEqual(move, { hostIds: ['web-1'], labels: ['web-1'], groupPath: 'prod/db' });
});

/**
 * The regression the whole feature rests on: tidying the picture must never be
 * able to reach the vault, and re-homing a machine must never also pin it where
 * it was dropped.
 */
const DRAG_INTO_DB = {
  dragged: [host('web-1', 600, 200, { groupPath: 'prod/web' })],
  groups: NESTED,
  positions: { 'host:web-1': { x: 520, y: 180 } },
};

test('a drop that re-homes a machine carries no coordinates to write', () => {
  const outcome = resolveNodeDrag({ ...DRAG_INTO_DB, canMoveHosts: true });
  assert.equal(outcome.kind, 'group-move');
  if (outcome.kind !== 'group-move') return;
  assert.deepEqual(outcome.move, {
    hostIds: ['web-1'],
    labels: ['web-1'],
    groupPath: 'prod/db',
  });
});

test('a drop that only tidies the picture carries every dragged coordinate', () => {
  const outcome = resolveNodeDrag({
    dragged: [
      host('web-1', 100, 100, { groupPath: 'prod/web' }),
      host('web-2', 140, 140, { groupPath: 'prod/web' }),
    ],
    groups: NESTED,
    positions: {
      'host:web-1': { x: 20, y: 30 },
      'host:web-2': { x: 60, y: 70 },
    },
    canMoveHosts: true,
  });
  assert.deepEqual(outcome, {
    kind: 'repositioned',
    positions: {
      'host:web-1': { x: 20, y: 30 },
      'host:web-2': { x: 60, y: 70 },
    },
  });
});

test('a read-only vault turns even a drop inside a container into tidying', () => {
  const outcome = resolveNodeDrag({ ...DRAG_INTO_DB, canMoveHosts: false });
  assert.deepEqual(outcome, {
    kind: 'repositioned',
    positions: { 'host:web-1': { x: 520, y: 180 } },
  });
});

test('the outcome copies the coordinates rather than handing back the caller object', () => {
  const positions = { 'host:web-1': { x: 5, y: 6 } };
  const outcome = resolveNodeDrag({
    dragged: [host('web-1', 5000, 5000, { groupPath: 'prod/web' })],
    groups: NESTED,
    positions,
    canMoveHosts: true,
  });
  if (outcome.kind !== 'repositioned') {
    assert.fail('a drop on empty canvas is tidying');
  }
  assert.notEqual(outcome.positions, positions);
  assert.deepEqual(outcome.positions, positions);
});
