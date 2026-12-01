import assert from "node:assert/strict";
import test from "node:test";

import type { GroupConfig, Host } from "./models.ts";
import { pickSpread, resolveSelector, selectorSize } from "./fleetSelector.ts";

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

const HOSTS: Host[] = [
  host("h1", { group: "prod/web", tags: ["role=web", "env=prod"] }),
  host("h2", { group: "prod/web/eu", tags: ["role=web", "env=prod"] }),
  host("h3", { group: "prod/db", tags: ["role=db", "env=prod"] }),
  host("h4", { group: "prod/db", tags: ["role=db", "env=staging"] }),
  host("h5", { group: "staging/web", tags: ["role=web", "env=staging"] }),
  host("h6", { group: "prod/serial", protocol: "serial" }),
];

const CONFIGS: GroupConfig[] = [
  { path: "prod", clusters: [{ id: "c1", name: "frontend", hostIds: ["h1", "h2", "h3"] }] },
  { path: "prod/db", clusters: [{ id: "c2", name: "db", hostIds: ["h3", "h4"] }] },
];

const context = { hosts: HOSTS, groupConfigs: CONFIGS };

test("a group selector takes the group and the groups nested under it", () => {
  assert.deepEqual(resolveSelector({ kind: "group", groupPath: "prod" }, context), [
    "h1", "h2", "h3", "h4",
  ]);
  assert.deepEqual(resolveSelector({ kind: "group", groupPath: "prod/web" }, context), ["h1", "h2"]);
});

test("a serial device is never picked, because a release runs shell commands", () => {
  const picked = resolveSelector({ kind: "group", groupPath: "prod" }, context);
  assert.equal(picked.includes("h6"), false);
  assert.deepEqual(
    resolveSelector({ kind: "hosts", hostIds: ["h6"] }, context),
    [],
  );
});

test("a cluster selector takes the cluster's resolved membership", () => {
  // c1 belongs to `prod`, so the machine in the nested `prod/db` is in it too.
  assert.deepEqual(resolveSelector({ kind: "cluster", clusterId: "c1" }, context), ["h1", "h2", "h3"]);
  assert.deepEqual(resolveSelector({ kind: "cluster", clusterId: "c2" }, context), ["h3", "h4"]);
  assert.deepEqual(resolveSelector({ kind: "cluster", clusterId: "nope" }, context), []);
});

test("a tag selector needs every asked tag and one of the optional ones", () => {
  assert.deepEqual(
    resolveSelector({ kind: "tags", all: ["role=db"] }, context),
    ["h3", "h4"],
  );
  assert.deepEqual(
    resolveSelector({ kind: "tags", all: ["role=web"], any: ["env=staging"] }, context),
    ["h5"],
  );
  assert.deepEqual(
    resolveSelector({ kind: "tags", any: ["env=prod", "env=staging"] }, context),
    ["h1", "h2", "h3", "h4", "h5"],
  );
  assert.deepEqual(resolveSelector({ kind: "tags", all: ["nope"] }, context), []);
});

test("a hand-picked list keeps only the machines that exist", () => {
  assert.deepEqual(
    resolveSelector({ kind: "hosts", hostIds: ["h3", "h1", "gone"] }, context),
    ["h3", "h1"],
  );
});

test("a canary is spread across the list, not taken from its front", () => {
  const picked = resolveSelector({
    kind: "ratio",
    of: { kind: "group", groupPath: "prod" },
    count: 2,
  }, context);
  assert.deepEqual(picked, ["h1", "h4"]);
});

test("a canary share is rounded off the base list", () => {
  const picked = resolveSelector({
    kind: "ratio",
    of: { kind: "group", groupPath: "prod" },
    percent: 50,
  }, context);
  // 50% of four machines is two, spread to the ends of the list.
  assert.deepEqual(picked, ["h1", "h4"]);
});

test("a canary pick is deterministic, so re-previewing never shuffles it", () => {
  const selector = {
    kind: "ratio",
    of: { kind: "group", groupPath: "prod" },
    count: 3,
  } as const;
  const first = resolveSelector(selector, context);
  const second = resolveSelector(selector, context);
  assert.deepEqual(first, second);
  // Three of four: the ends plus one in the middle.
  assert.deepEqual(first, ["h1", "h3", "h4"]);
});

test("a canary can be taken off another selector", () => {
  const picked = resolveSelector({
    kind: "ratio",
    of: { kind: "tags", all: ["role=web"] },
    count: 2,
  }, context);
  assert.deepEqual(picked, ["h1", "h5"]);
});

test("exclusions are subtracted from a selector", () => {
  const picked = resolveSelector({
    kind: "minus",
    base: { kind: "group", groupPath: "prod" },
    exceptHostIds: ["h1", "h3"],
  }, context);
  assert.deepEqual(picked, ["h2", "h4"]);
});

test("the size of a selector is the size of what it picks", () => {
  assert.equal(selectorSize({ kind: "group", groupPath: "prod" }, context), 4);
  assert.equal(
    selectorSize({ kind: "cluster", clusterId: "c2" }, context),
    2,
  );
});

test("a spread pick covers the whole list when it takes everything", () => {
  assert.deepEqual(pickSpread(["a", "b", "c"], 3), ["a", "b", "c"]);
  assert.deepEqual(pickSpread(["a", "b", "c"], 5), ["a", "b", "c"]);
  assert.deepEqual(pickSpread(["a", "b", "c"], 0), []);
  assert.deepEqual(pickSpread([], 2), []);
});
