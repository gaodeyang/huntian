import assert from "node:assert/strict";
import test from "node:test";

import type { TopologyNode, TopologyRegion } from "./fleetTopology.ts";
import {
  applySavedPositions,
  packTopology,
  type LaidOutTopology,
  type LaidOutTopologyNode,
} from "./fleetTopologyLayout.ts";

const node = (id: string, overrides: Partial<TopologyNode> = {}): TopologyNode => ({
  id,
  kind: "host",
  label: id,
  hostId: id.replace(/^host:/, ""),
  ...overrides,
});

const group = (id: string, overrides: Partial<TopologyNode> = {}): TopologyNode =>
  node(id, { kind: "group", ...overrides, groupPath: id.replace(/^group:/, "") });

const region = (
  id: string,
  groupPath: string,
  hostIds: string[],
  overrides: Partial<TopologyRegion> = {},
): TopologyRegion => ({
  id,
  kind: "cluster",
  label: id,
  clusterId: id.replace(/^cluster:/, ""),
  groupPath,
  hostIds,
  color: "#3b82f6",
  ...overrides,
});

const byId = (laidOut: LaidOutTopology, id: string): LaidOutTopologyNode | undefined =>
  laidOut.nodes.find((candidate) => candidate.id === id);

test("a machine sits inside its group, and the group is sized to hold it", () => {
  const laidOut = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [],
  });

  const prod = byId(laidOut, "group:prod");
  const host = byId(laidOut, "host:a");

  // 12 left + 176 wide + 12 right.
  assert.equal(prod?.width, 200);
  // 26 header + 8 top + 68 tall + 12 bottom.
  assert.equal(prod?.height, 114);
  // The machine's place is a place inside the group, not on the canvas.
  assert.deepEqual(host?.position, { x: 12, y: 34 });
});

test("machines in a group sit side by side on a grid, not in a strip", () => {
  const laidOut = packTopology({
    nodes: [
      group("group:prod"),
      ...Array.from({ length: 19 }, (_, index) =>
        node(`host:${index}`, { parentId: "group:prod" })),
    ],
    regions: [],
  });

  const prod = byId(laidOut, "group:prod");
  const hosts = laidOut.nodes.filter((candidate) => candidate.kind === "host");

  // Four across, five down: the group is a block an operator can take in at a
  // glance, not a four-thousand-pixel strip they have to scroll along.
  const xs = new Set(hosts.map((host) => host.position.x));
  const ys = new Set(hosts.map((host) => host.position.y));
  assert.equal(xs.size, 4);
  assert.equal(ys.size, 5);
  assert.ok((prod?.width ?? 0) < 1000, `the group is ${prod?.width} wide`);
});

test("the root is three bands: groups, then loose machines, then the infrastructure", () => {
  const laidOut = packTopology({
    nodes: [
      group("group:prod"),
      node("host:inside", { parentId: "group:prod" }),
      node("host:loose"),
      { id: "subnet:10.0.0.0/24", kind: "subnet", label: "10.0.0.0/24" },
    ],
    regions: [],
  });

  const prod = byId(laidOut, "group:prod");
  const loose = byId(laidOut, "host:loose");
  const subnet = byId(laidOut, "subnet:10.0.0.0/24");

  assert.deepEqual(prod?.position, { x: 0, y: 0 });
  assert.ok((loose?.position.y ?? 0) > (prod?.height ?? 0));
  assert.ok((subnet?.position.y ?? 0) > (loose?.position.y ?? 0));
});

test("a nested group is placed inside its parent", () => {
  const laidOut = packTopology({
    nodes: [
      group("group:prod"),
      group("group:prod/web", { parentId: "group:prod" }),
      node("host:a", { parentId: "group:prod/web" }),
    ],
    regions: [],
  });

  const prod = byId(laidOut, "group:prod");
  const web = byId(laidOut, "group:prod/web");

  assert.deepEqual(web?.position, { x: 12, y: 34 });
  // The outer group is sized around the inner one, not around a bare box.
  assert.ok((prod?.width ?? 0) > (web?.width ?? 0));
  assert.ok((prod?.height ?? 0) > (web?.height ?? 0));
});

test("an empty group keeps the smallest box a group can be", () => {
  const laidOut = packTopology({ nodes: [group("group:staging")], regions: [] });

  assert.equal(byId(laidOut, "group:staging")?.width, 160);
  assert.equal(byId(laidOut, "group:staging")?.height, 56);
});

test("an empty topology packs to nothing", () => {
  assert.deepEqual(packTopology({ nodes: [], regions: [] }), { nodes: [], regions: [] });
});

test("a cluster is a region around its machines, placed inside the owning group", () => {
  const laidOut = packTopology({
    nodes: [
      group("group:prod"),
      node("host:a", { parentId: "group:prod" }),
      node("host:b", { parentId: "group:prod" }),
    ],
    regions: [region("cluster:c1", "prod", ["a", "b"])],
  });

  const drawn = laidOut.regions[0];
  // Two machines side by side: the region covers both, with room around them.
  assert.equal(drawn?.width, 384);
  assert.equal(drawn?.height, 88);
  // The region's place is a place inside the group, like a machine's.
  assert.deepEqual(drawn?.position, { x: 2, y: 24 });
});

test("a cluster with no machine on screen is not drawn", () => {
  const laidOut = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [region("cluster:c1", "prod", ["gone"])],
  });

  assert.deepEqual(laidOut.regions, []);
});

test("a saved coordinate wins over the packing and is marked pinned", () => {
  const base = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [],
  });

  const overlaid = applySavedPositions(base, { "host:a": { x: 999, y: -5 } });

  assert.deepEqual(byId(overlaid, "host:a")?.position, { x: 999, y: -5 });
  assert.equal(byId(overlaid, "host:a")?.pinned, true);
  assert.equal(byId(overlaid, "group:prod")?.pinned, false);
});

test("a non-finite saved coordinate is ignored rather than moving a node off-canvas", () => {
  const base = packTopology({ nodes: [node("host:a")], regions: [] });

  const overlaid = applySavedPositions(base, {
    "host:a": { x: Number.NaN, y: 0 },
  });

  assert.equal(byId(overlaid, "host:a")?.pinned, false);
});

test("a group grows to cover a machine dragged outside it", () => {
  const base = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [],
  });

  const overlaid = applySavedPositions(base, { "host:a": { x: 400, y: 500 } });

  // 400 + 176 wide + 12 right, 500 + 68 tall + 12 bottom.
  assert.equal(byId(overlaid, "group:prod")?.width, 588);
  assert.equal(byId(overlaid, "group:prod")?.height, 580);
});

test("a nested group grows from the inside out", () => {
  const base = packTopology({
    nodes: [
      group("group:prod"),
      group("group:prod/web", { parentId: "group:prod" }),
      node("host:a", { parentId: "group:prod/web" }),
    ],
    regions: [],
  });

  const overlaid = applySavedPositions(base, { "host:a": { x: 300, y: 300 } });

  const web = byId(overlaid, "group:prod/web");
  const prod = byId(overlaid, "group:prod");
  // The inner group grows to hold the machine the operator moved.
  assert.equal(web?.width, 300 + 176 + 12);
  // The outer group then grows around the inner one, which sits at x=12.
  assert.ok((prod?.width ?? 0) >= 12 + (web?.width ?? 0) + 12);
});

test("a machine dragged to a negative coordinate is left overflowing", () => {
  const base = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [],
  });

  const overlaid = applySavedPositions(base, { "host:a": { x: -100, y: -100 } });

  // Moving a hand-placed machine to tidy the graph is the surprise an operator
  // who placed it by hand does not want, so the box does not chase it.
  assert.equal(byId(overlaid, "group:prod")?.width, 200);
  assert.equal(byId(overlaid, "group:prod")?.height, 114);
});

test("overlaying saved positions does not repack the picture", () => {
  const base = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [],
  });
  const before = JSON.parse(JSON.stringify(base)) as LaidOutTopology;

  const overlaid = applySavedPositions(base, { "host:a": { x: 40, y: 50 } });

  assert.deepEqual(base, before);
  assert.deepEqual(byId(overlaid, "host:a")?.position, { x: 40, y: 50 });
});

test("a region follows a machine that was dragged", () => {
  const base = packTopology({
    nodes: [group("group:prod"), node("host:a", { parentId: "group:prod" })],
    regions: [region("cluster:c1", "prod", ["a"])],
  });

  const overlaid = applySavedPositions(base, { "host:a": { x: 200, y: 60 } });

  // The outline is around the machine, wherever the machine now is.
  assert.equal(overlaid.regions[0]?.position.x, 190);
});
