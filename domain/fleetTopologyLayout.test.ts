import assert from "node:assert/strict";
import test from "node:test";

import type { TopologyEdge, TopologyNode } from "./fleetTopology.ts";
import {
  applySavedPositions,
  autoLayoutTopology,
  layoutTopology,
  type LaidOutTopologyNode,
  type TopologyLayoutGraph,
  type TopologyLayoutPlacement,
} from "./fleetTopologyLayout.ts";

const node = (id: string, overrides: Partial<TopologyNode> = {}): TopologyNode => ({
  id,
  kind: "host",
  label: id,
  ...overrides,
});

const group = (id: string, overrides: Partial<TopologyNode> = {}): TopologyNode =>
  node(id, { kind: "group", ...overrides });

const edge = (id: string, source: string, target: string): TopologyEdge => ({
  id,
  kind: "jumps-through",
  source,
  target,
});

/** Records the graph handed to the engine so tests can assert what it saw. */
const fakeEngine = (
  placements: Record<string, TopologyLayoutPlacement>,
  seen?: TopologyLayoutGraph[],
) => async (graph: TopologyLayoutGraph) => {
  seen?.push(graph);
  return placements;
};

const place = (x: number, y: number, size?: { width: number; height: number }) => ({
  position: { x, y },
  ...(size ? { size } : {}),
});

const byId = (nodes: Awaited<ReturnType<typeof layoutTopology>>, id: string) =>
  nodes.find((candidate) => candidate.id === id);

test("auto layout takes every position from the engine", async () => {
  const laidOut = await layoutTopology({
    nodes: [node("host:a"), node("host:b")],
    edges: [],
    layout: fakeEngine({ "host:a": place(10, 20), "host:b": place(30, 40) }),
  });

  assert.deepEqual(laidOut.map((entry) => entry.position), [{ x: 10, y: 20 }, { x: 30, y: 40 }]);
  assert.deepEqual(laidOut.map((entry) => entry.pinned), [false, false]);
});

test("a saved coordinate wins over the engine and is marked pinned", async () => {
  const laidOut = await layoutTopology({
    nodes: [node("host:a"), node("host:b")],
    edges: [],
    savedPositions: { "host:b": { x: 999, y: -5 } },
    layout: fakeEngine({ "host:a": place(10, 20), "host:b": place(30, 40) }),
  });

  assert.deepEqual(byId(laidOut, "host:a")?.position, { x: 10, y: 20 });
  assert.deepEqual(byId(laidOut, "host:b")?.position, { x: 999, y: -5 });
  assert.deepEqual(laidOut.map((entry) => entry.pinned), [false, true]);
});

test("a non-finite saved coordinate is ignored rather than moving a node off-canvas", async () => {
  const laidOut = await layoutTopology({
    nodes: [node("host:a"), node("host:b")],
    edges: [],
    savedPositions: {
      "host:a": { x: 10, y: Number.NaN },
      "host:b": { x: Number.POSITIVE_INFINITY, y: 0 },
    },
    layout: fakeEngine({ "host:a": place(10, 20), "host:b": place(30, 40) }),
  });

  assert.deepEqual(laidOut.map((entry) => entry.position), [{ x: 10, y: 20 }, { x: 30, y: 40 }]);
  assert.deepEqual(laidOut.map((entry) => entry.pinned), [false, false]);
});

test("a node the engine never placed lands at the origin instead of undefined", async () => {
  const laidOut = await layoutTopology({
    nodes: [node("host:a"), node("host:missed")],
    edges: [],
    layout: fakeEngine({ "host:a": place(10, 20) }),
  });

  assert.deepEqual(byId(laidOut, "host:missed")?.position, { x: 0, y: 0 });
});

test("the engine's size wins, then the caller's, then the per-kind default", async () => {
  const laidOut = await layoutTopology({
    nodes: [node("host:engine"), node("host:caller"), node("host:default")],
    edges: [],
    nodeSize: () => ({ width: 111, height: 22 }),
    layout: fakeEngine({ "host:engine": place(0, 0, { width: 300, height: 90 }) }),
  });

  assert.deepEqual(
    laidOut.map((entry) => [entry.width, entry.height]),
    [[300, 90], [111, 22], [111, 22]],
  );
});

test("a dangling edge never reaches the engine", async () => {
  const seen: TopologyLayoutGraph[] = [];

  await layoutTopology({
    nodes: [node("host:a")],
    edges: [edge("e1", "host:a", "host:gone"), edge("e2", "host:a", "host:a")],
    layout: fakeEngine({}, seen),
  });

  assert.deepEqual(seen[0]?.edges, [{ id: "e2", source: "host:a", target: "host:a" }]);
});

test("a parentId pointing outside the node set is dropped, not forwarded", async () => {
  const seen: TopologyLayoutGraph[] = [];

  await layoutTopology({
    nodes: [node("host:a", { parentId: "group:gone" })],
    edges: [],
    layout: fakeEngine({}, seen),
  });

  assert.deepEqual(seen[0]?.nodes, [{ id: "host:a", width: 200, height: 78 }]);
});

test("a group grows to cover a child pinned outside what the engine sized", async () => {
  const laidOut = await layoutTopology({
    nodes: [
      group("group:prod"),
      node("host:a", { parentId: "group:prod" }),
    ],
    edges: [],
    savedPositions: { "host:a": { x: 400, y: 500 } },
    layout: fakeEngine({
      "group:prod": place(0, 0, { width: 260, height: 180 }),
      "host:a": place(20, 40),
    }),
  });

  // 400 + 200 wide + 20 right padding, 500 + 78 tall + 20 bottom padding.
  assert.equal(byId(laidOut, "group:prod")?.width, 620);
  assert.equal(byId(laidOut, "group:prod")?.height, 598);
});

test("a nested group grows from the inside out", async () => {
  const laidOut = await layoutTopology({
    nodes: [
      group("group:prod"),
      group("group:prod/web", { parentId: "group:prod" }),
      node("host:a", { parentId: "group:prod/web" }),
    ],
    edges: [],
    savedPositions: { "host:a": { x: 300, y: 300 } },
    layout: fakeEngine({
      "group:prod": place(0, 0, { width: 260, height: 180 }),
      "group:prod/web": place(20, 40, { width: 260, height: 180 }),
      "host:a": place(20, 40),
    }),
  });

  // Inner: 300 + 200 + 20 = 520 wide. Outer holds the inner at x=20, so it
  // needs 20 + 520 + 20 = 560. Growing the outer first would have used 280.
  assert.equal(byId(laidOut, "group:prod/web")?.width, 520);
  assert.equal(byId(laidOut, "group:prod")?.width, 560);
});

test("an empty group keeps the size the engine gave it", async () => {
  const laidOut = await layoutTopology({
    nodes: [group("group:staging")],
    edges: [],
    layout: fakeEngine({ "group:staging": place(0, 0, { width: 300, height: 120 }) }),
  });

  assert.equal(byId(laidOut, "group:staging")?.width, 300);
  assert.equal(byId(laidOut, "group:staging")?.height, 120);
});

test("an empty topology lays out to an empty list", async () => {
  const seen: TopologyLayoutGraph[] = [];

  const laidOut = await layoutTopology({
    nodes: [],
    edges: [],
    layout: fakeEngine({}, seen),
  });

  assert.deepEqual(laidOut, []);
  assert.deepEqual(seen[0], { nodes: [], edges: [] });
});

test("the automatic pass never marks a node pinned", async () => {
  const laidOut = await autoLayoutTopology({
    nodes: [node("host:a"), node("host:b")],
    edges: [],
    layout: fakeEngine({ "host:a": place(1, 2), "host:b": place(3, 4) }),
  });

  assert.deepEqual(laidOut.map((entry) => entry.pinned), [false, false]);
});

test("overlaying saved positions is synchronous and does not call the engine", async () => {
  const base = await autoLayoutTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    edges: [],
    layout: fakeEngine({
      "group:prod": place(0, 0, { width: 260, height: 180 }),
      "host:a": place(20, 40),
    }),
  });
  assert.deepEqual(base.map((entry) => entry.position), [{ x: 0, y: 0 }, { x: 20, y: 40 }]);

  const overlaid = applySavedPositions(base, { "host:a": { x: 400, y: 500 } });

  assert.deepEqual(overlaid.map((entry) => entry.position), [{ x: 0, y: 0 }, { x: 400, y: 500 }]);
  assert.deepEqual(overlaid.map((entry) => entry.pinned), [false, true]);
  // The container grew to cover the child that was just dragged outside it.
  assert.equal(byId(overlaid, "group:prod")?.width, 620);
  assert.equal(byId(overlaid, "group:prod")?.height, 598);
});

test("overlaying nothing leaves the automatic layout as it was", async () => {
  const base = await autoLayoutTopology({
    nodes: [node("host:a")],
    edges: [],
    layout: fakeEngine({ "host:a": place(7, 8) }),
  });

  const overlaid = applySavedPositions(base);

  assert.deepEqual(overlaid.map((entry) => entry.position), [{ x: 7, y: 8 }]);
  assert.deepEqual(overlaid.map((entry) => entry.pinned), [false]);
});

test("overlaying does not mutate the layout it was given", async () => {
  const base: LaidOutTopologyNode[] = await autoLayoutTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    edges: [],
    layout: fakeEngine({
      "group:prod": place(0, 0, { width: 260, height: 180 }),
      "host:a": place(20, 40),
    }),
  });
  const before = JSON.parse(JSON.stringify(base)) as LaidOutTopologyNode[];

  applySavedPositions(base, { "host:a": { x: 400, y: 500 } });

  assert.deepEqual(base, before);
});
