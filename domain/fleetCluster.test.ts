import assert from "node:assert/strict";
import test from "node:test";

import type { GroupConfig, Host } from "./models.ts";
import {
  findCluster,
  listClusters,
  resolveCluster,
  resolveClusters,
  sanitizeCluster,
  withCluster,
  withClusterHosts,
  withoutCluster,
} from "./fleetCluster.ts";

const host = (id: string, overrides: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  username: "root",
  protocol: "ssh",
  tags: [],
  os: "linux",
  ...overrides,
});

const groupConfig = (path: string, overrides: Partial<GroupConfig> = {}): GroupConfig => ({
  path,
  ...overrides,
});

test("a group without clusters has none", () => {
  assert.deepEqual(listClusters(groupConfig("prod")), []);
  assert.deepEqual(listClusters(undefined), []);
  assert.deepEqual(listClusters(groupConfig("prod", { clusters: "nope" as never })), []);
});

test("stored cluster data is treated as untrusted input", () => {
  assert.equal(sanitizeCluster({ name: "no id" }), null);
  assert.equal(sanitizeCluster("not an object"), null);
  assert.equal(sanitizeCluster({ id: "  " }), null);

  const sanitized = sanitizeCluster({
    id: " c1 ",
    name: "  web  ",
    hostIds: ["h1", "h1", " ", 7, "h2"],
    notes: "",
  });
  assert.deepEqual(sanitized, { id: "c1", name: "web", hostIds: ["h1", "h2"] });

  // A cluster with no name falls back to its id, so it is still addressable.
  assert.deepEqual(sanitizeCluster({ id: "c2" }), { id: "c2", name: "c2", hostIds: [] });
});

test("duplicate cluster ids are listed once", () => {
  const clusters = listClusters(groupConfig("prod", {
    clusters: [
      { id: "c1", name: "first", hostIds: [] },
      { id: "c1", name: "second", hostIds: [] },
      { id: "c2", name: "other", hostIds: [] },
    ],
  }));
  assert.deepEqual(clusters.map((cluster) => cluster.id), ["c1", "c2"]);
  assert.equal(clusters[0].name, "first");
});

test("a cluster resolves against the vault, and says what drifted", () => {
  const hosts = [
    host("h1", { group: "prod/web" }),
    host("h2", { group: "prod/web/eu" }),
    host("h3", { group: "prod/db" }),
  ];
  const cluster = { id: "c1", name: "web", hostIds: ["h1", "h2", "h3", "gone"] };
  const resolved = resolveCluster(cluster, "prod/web", hosts);

  // h2 sits in a nested group, which the vault tree counts as being in prod/web.
  assert.deepEqual(resolved.hostIds, ["h1", "h2"]);
  assert.deepEqual(resolved.outOfGroupHostIds, ["h3"]);
  assert.deepEqual(resolved.missingHostIds, ["gone"]);
});

test("every cluster of every group resolves", () => {
  const hosts = [host("h1", { group: "prod/web" }), host("h2", { group: "prod/db" })];
  const configs = [
    groupConfig("prod", { clusters: [{ id: "c1", name: "web", hostIds: ["h1"] }] }),
    groupConfig("prod/web", { clusters: [{ id: "c2", name: "eu", hostIds: ["h1", "h2"] }] }),
  ];
  const resolved = resolveClusters(configs, hosts);
  assert.deepEqual(resolved.map((entry) => [entry.cluster.id, entry.hostIds]), [
    ["c1", ["h1"]],
    ["c2", ["h1"]],
  ]);
  assert.equal(resolved[1].outOfGroupHostIds.length, 1);
});

test("a cluster is found by id across groups", () => {
  const configs = [
    groupConfig("prod", { clusters: [{ id: "c1", name: "web", hostIds: [] }] }),
    groupConfig("prod/db", { clusters: [{ id: "c2", name: "db", hostIds: [] }] }),
  ];
  assert.equal(findCluster(configs, "c2")?.groupConfig.path, "prod/db");
  assert.equal(findCluster(configs, "nope"), undefined);
});

test("writing a cluster replaces it in place and appends a new one", () => {
  const config = groupConfig("prod", {
    clusters: [
      { id: "c1", name: "web", hostIds: [] },
      { id: "c2", name: "db", hostIds: [] },
    ],
  });
  const renamed = withCluster(config, { id: "c1", name: "frontend", hostIds: ["h1"] });
  assert.deepEqual(renamed.clusters?.map((cluster) => [cluster.id, cluster.name]), [
    ["c1", "frontend"],
    ["c2", "db"],
  ]);

  const added = withCluster(renamed, { id: "c3", name: "new", hostIds: [] });
  assert.deepEqual(added.clusters?.map((cluster) => cluster.id), ["c1", "c2", "c3"]);
});

test("removing the last cluster drops the empty field", () => {
  const config = groupConfig("prod", { clusters: [{ id: "c1", name: "web", hostIds: [] }] });
  const cleared = withoutCluster(config, "c1");
  assert.equal("clusters" in cleared, false);
  assert.equal(cleared.path, "prod");
});

test("membership is restricted to the machines of the group", () => {
  const hosts = [
    host("h1", { group: "prod/web" }),
    host("h2", { group: "prod/db" }),
    host("h3", { group: "prod/web/eu" }),
  ];
  const config = groupConfig("prod/web", {
    clusters: [{ id: "c1", name: "web", hostIds: ["h1"] }],
  });
  const updated = withClusterHosts(config, "c1", ["h1", "h2", "h3", "h1"], hosts);
  assert.deepEqual(updated.clusters?.[0].hostIds, ["h1", "h3"]);
});

test("writing membership to a cluster that is not there changes nothing", () => {
  const config = groupConfig("prod/web", {
    clusters: [{ id: "c1", name: "web", hostIds: ["h1"] }],
  });
  assert.equal(withClusterHosts(config, "nope", [], []), config);
});
