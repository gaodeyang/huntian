import assert from "node:assert/strict";
import test from "node:test";

import { clusterMemberships, clusterRegions } from "./fleetClusterRegion.ts";
import type { GroupConfig, Host } from "./models.ts";

const host = (id: string, group?: string): Host => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  username: "root",
  protocol: "ssh",
  tags: [],
  os: "linux",
  ...(group ? { group } : {}),
});

const HOSTS: Host[] = [
  host("h1", "prod/web"),
  host("h2", "prod/web/eu"),
  host("h3", "prod/db"),
  host("h4", "staging/web"),
];

const CONFIGS: GroupConfig[] = [
  { path: "prod", clusters: [{ id: "c1", name: "frontend", hostIds: ["h1", "h2"] }] },
  { path: "prod/db", clusters: [{ id: "c2", name: "db", hostIds: ["h3", "h4"] }] },
];

test("a cluster is a box inside the group that owns it", () => {
  const regions = clusterRegions(CONFIGS, HOSTS);

  assert.deepEqual(regions.map(region => region.clusterId), ["c1", "c2"]);
  assert.equal(regions[0].name, "frontend");
  assert.equal(regions[0].groupPath, "prod");
  assert.deepEqual(regions[0].hostIds, ["h1", "h2"]);
});

test("a machine that moved out of the group is reported, not silently kept", () => {
  // h4 lives in `staging/web`, so it is not in the `prod/db` cluster any more.
  const [region] = clusterRegions(CONFIGS, HOSTS).filter(entry => entry.clusterId === "c2");

  assert.deepEqual(region.hostIds, ["h3"]);
  assert.deepEqual(region.outOfGroupHostIds, ["h4"]);
});

test("a machine the vault no longer has is reported as missing", () => {
  const configs: GroupConfig[] = [
    { path: "prod", clusters: [{ id: "c1", name: "frontend", hostIds: ["h1", "gone"] }] },
  ];
  const [region] = clusterRegions(configs, HOSTS);

  assert.deepEqual(region.hostIds, ["h1"]);
  assert.deepEqual(region.missingHostIds, ["gone"]);
});

test("the order of the clusters is the vault's own, so the picture is stable", () => {
  const configs: GroupConfig[] = [
    { path: "prod", clusters: [
      { id: "c2", name: "second", hostIds: [] },
      { id: "c1", name: "first", hostIds: [] },
    ] },
  ];

  assert.deepEqual(clusterRegions(configs, HOSTS).map(region => region.clusterId), ["c2", "c1"]);
});

test("a group with no clusters contributes no box", () => {
  const regions = clusterRegions([{ path: "prod" }], HOSTS);
  assert.deepEqual(regions, []);
});

test("a machine in two clusters is a member of both", () => {
  // Clusters overlap by design, so the picture is drawn per membership.
  const configs: GroupConfig[] = [
    { path: "prod", clusters: [{ id: "c1", name: "frontend", hostIds: ["h1"] }] },
    { path: "prod/web", clusters: [{ id: "c2", name: "eu", hostIds: ["h1", "h2"] }] },
  ];

  const memberships = clusterMemberships(clusterRegions(configs, HOSTS));
  assert.deepEqual(
    memberships.get("h1")?.map(region => region.clusterId),
    ["c1", "c2"],
  );
  assert.deepEqual(memberships.get("h2")?.map(region => region.clusterId), ["c2"]);
  assert.equal(memberships.has("h3"), false);
});
