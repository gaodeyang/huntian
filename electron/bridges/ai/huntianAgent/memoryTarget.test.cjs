"use strict";

// Memory partition targets (huntianAgent.md §memory): the grammar that names
// the three layers — the user's own, one environment's shared layer, and one
// machine inside one environment — and the rules that keep the environments
// apart.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  GLOBAL_TARGET,
  ENVIRONMENT_TARGET,
  SHARED_PART,
  UNGROUPED_ENVIRONMENT,
  environmentOf,
  environmentSegment,
  environmentTarget,
  isEnvironmentSegment,
  machineTarget,
  parseTarget,
  targetEnvironment,
  isPartitionTarget,
} = require("./memoryTarget.cjs");

test("the global target is the user's own layer", () => {
  assert.equal(GLOBAL_TARGET, "user");
  assert.equal(targetEnvironment(GLOBAL_TARGET), null);
  assert.equal(isPartitionTarget(GLOBAL_TARGET), true);
});

test("the environment layer selector is not a partition name", () => {
  // `environment` asks for "the shared layer of the turn's environment" — the
  // store turns it into `<env>@shared`. As a target on its own it names
  // nothing and must not be mistaken for a partition.
  assert.equal(ENVIRONMENT_TARGET, "environment");
  assert.equal(parseTarget(ENVIRONMENT_TARGET), null);
  assert.equal(isPartitionTarget(ENVIRONMENT_TARGET), false);
  assert.equal(targetEnvironment(ENVIRONMENT_TARGET), null);
});

test("environmentSegment keeps a clean name verbatim and digests a dirty one", () => {
  assert.equal(environmentSegment("prod"), "prod");
  assert.equal(environmentSegment("  prod  "), "prod");
  assert.equal(environmentSegment("prod-web_1.2"), "prod-web_1.2");

  const dirty = environmentSegment("生产 环境");
  assert.match(dirty, /^[^ ]*_[0-9a-f]{8}$/u, "a cleaned name gets a digest suffix");
  assert.notEqual(dirty, environmentSegment("prod 环境"));
});

test("a name the directory cannot spell is hashed, not folded into ungrouped", () => {
  // The machines in no group own the name "ungrouped"; a group named in a
  // script the directory cannot spell must not land among them.
  const chinese = environmentSegment("生产");
  assert.notEqual(chinese, UNGROUPED_ENVIRONMENT);
  assert.match(chinese, /^env_[0-9a-f]{8}$/u);
  assert.notEqual(chinese, environmentSegment("已发布"));
});

test("a segment is never a path", () => {
  for (const name of ["..", ".", "...", "..", "../.."]) {
    const segment = environmentSegment(name);
    assert.notEqual(segment, "..", `"${name}" must not stay a parent directory`);
    assert.notEqual(segment, ".");
    assert.ok(!segment.includes("/"));
    assert.ok(!segment.endsWith("."), "the file system drops a trailing dot");
  }
});

test("environmentSegment is idempotent: a segment may travel through and come back", () => {
  for (const name of ["prod", "生产 环境", "a".repeat(80), "..", "已发布", "prod."]) {
    const segment = environmentSegment(name);
    assert.equal(environmentSegment(segment), segment, `not idempotent for ${name}`);
  }
  assert.ok(environmentSegment("a".repeat(80)).length <= 48);
});

test("the machines that belong to no group are an environment of their own", () => {
  assert.equal(environmentSegment(""), UNGROUPED_ENVIRONMENT);
  assert.equal(environmentSegment("   "), UNGROUPED_ENVIRONMENT);
  assert.equal(environmentSegment(undefined), UNGROUPED_ENVIRONMENT);
});

test("environmentOf distinguishes 'no environment' from the ungrouped one", () => {
  assert.equal(environmentOf(undefined), null);
  assert.equal(environmentOf(null), null);
  // The empty name is a real environment: the machines in no group.
  assert.equal(environmentOf(""), UNGROUPED_ENVIRONMENT);
  assert.equal(environmentOf("prod"), "prod");
});

test("parseTarget reads the environment and the part", () => {
  assert.deepEqual(parseTarget("prod@shared"), { environment: "prod", part: "shared", shared: true });
  assert.deepEqual(parseTarget("prod@ip4_10_0_0_1"), { environment: "prod", part: "ip4_10_0_0_1", shared: false });
  assert.deepEqual(parseTarget("prod@host_h_7f3a91c2"), { environment: "prod", part: "host_h_7f3a91c2", shared: false });

  // Not targets.
  assert.equal(parseTarget("ip4_10_0_0_1"), null, "a legacy bare scope key is not a target");
  assert.equal(parseTarget("prod@"), null);
  assert.equal(parseTarget("@shared"), null);
  assert.equal(parseTarget("prod@nonsense"), null, "the part must be a scope key");
  assert.equal(parseTarget(""), null);
  assert.equal(parseTarget(undefined), null);
});

test("a target may not carry an environment the directory could not spell", () => {
  // A target arrives from the renderer as well as from the store: a
  // hand-written one must not name a directory outside the memory tree.
  assert.equal(parseTarget("..@shared"), null);
  assert.equal(parseTarget("../..@ip4_10_0_0_1"), null);
  assert.equal(parseTarget("生产@shared"), null, "an environment is a segment, never a raw name");
  assert.equal(isPartitionTarget("..@shared"), false);
});

test("environmentTarget and machineTarget name the two environment-scoped layers", () => {
  assert.equal(environmentTarget("prod"), `prod@${SHARED_PART}`);
  assert.equal(environmentTarget(undefined), null);
  assert.equal(environmentTarget(null), null);

  assert.equal(machineTarget("prod", "ip4_10_0_0_1"), "prod@ip4_10_0_0_1");
  // No environment: the partition keeps its bare scope key and stays unclaimed.
  assert.equal(machineTarget(undefined, "ip4_10_0_0_1"), "ip4_10_0_0_1");
  assert.equal(machineTarget(null, "ip4_10_0_0_1"), "ip4_10_0_0_1");
});

test("targetEnvironment reports the environment a partition belongs to", () => {
  assert.equal(targetEnvironment("prod@shared"), "prod");
  assert.equal(targetEnvironment("prod@ip4_10_0_0_1"), "prod");
  assert.equal(targetEnvironment(GLOBAL_TARGET), null);
  assert.equal(targetEnvironment("ip4_10_0_0_1"), null, "a legacy partition belongs to nobody yet");
});

test("isPartitionTarget accepts what the store can write to and nothing else", () => {
  assert.equal(isPartitionTarget("user"), true);
  assert.equal(isPartitionTarget("prod@shared"), true);
  assert.equal(isPartitionTarget("prod@ip4_10_0_0_1"), true);
  assert.equal(isPartitionTarget("ip4_10_0_0_1"), true, "a legacy machine partition is still one");

  assert.equal(isPartitionTarget("environment"), false);
  assert.equal(isPartitionTarget("prod@nonsense"), false);
  assert.equal(isPartitionTarget(""), false);
  assert.equal(isPartitionTarget(undefined), false);
});

test("isEnvironmentSegment tells a segment from a name", () => {
  assert.equal(isEnvironmentSegment("prod"), true);
  assert.equal(isEnvironmentSegment("env_1a2b3c4d"), true);
  assert.equal(isEnvironmentSegment("ungrouped"), true);
  assert.equal(isEnvironmentSegment(".."), false);
  assert.equal(isEnvironmentSegment("生产"), false);
  assert.equal(isEnvironmentSegment(""), false);
});
