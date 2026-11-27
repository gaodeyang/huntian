"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  DEFAULT_SETTINGS,
  createSettingsStore,
  mergeSettings,
} = require("./settings.cjs");

async function withStore(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-settings-"));
  try {
    return await run(createSettingsStore({ root }), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("a missing file reads as the defaults", async () => {
  await withStore(async (store) => {
    assert.deepEqual(await store.read(), DEFAULT_SETTINGS);
  });
});

test("a partial file keeps the defaults it does not mention", async () => {
  await withStore(async (store) => {
    await fs.writeFile(
      store.file,
      JSON.stringify({ permissionMode: "auto" }),
      "utf8",
    );
    const settings = await store.read();
    assert.equal(settings.permissionMode, "auto");
    assert.deepEqual(settings.memory, DEFAULT_SETTINGS.memory);
    assert.deepEqual(settings.subagents, DEFAULT_SETTINGS.subagents);
  });
});

test("mergeSettings clamps the subagent ceilings to the compiled-in limits", () => {
  const merged = mergeSettings({
    v: 1,
    permissionMode: "confirm",
    memory: { enabled: true, userIndexBudget: 1, hostIndexBudget: 2, recallTopN: 3 },
    instructionsBudget: 10,
    subagents: { maxDepth: 9, maxConcurrent: 99 },
  });
  assert.equal(merged.subagents.maxDepth, DEFAULT_SETTINGS.subagents.maxDepth);
  assert.equal(merged.subagents.maxConcurrent, DEFAULT_SETTINGS.subagents.maxConcurrent);
});

test("mergeSettings rejects non-positive numbers and keeps the default", () => {
  const merged = mergeSettings({
    memory: { userIndexBudget: 0, hostIndexBudget: -5, recallTopN: Number.NaN },
    instructionsBudget: 0,
    subagents: { maxDepth: 0, maxConcurrent: -1 },
  });
  assert.equal(merged.memory.userIndexBudget, DEFAULT_SETTINGS.memory.userIndexBudget);
  assert.equal(merged.memory.hostIndexBudget, DEFAULT_SETTINGS.memory.hostIndexBudget);
  assert.equal(merged.memory.recallTopN, DEFAULT_SETTINGS.memory.recallTopN);
  assert.equal(merged.instructionsBudget, DEFAULT_SETTINGS.instructionsBudget);
  assert.equal(merged.subagents.maxDepth, DEFAULT_SETTINGS.subagents.maxDepth);
  assert.equal(merged.subagents.maxConcurrent, DEFAULT_SETTINGS.subagents.maxConcurrent);
});

test("mergeSettings lowers the subagent ceilings but never raises them", () => {
  const lowered = mergeSettings({ subagents: { maxDepth: 1, maxConcurrent: 1 } });
  assert.equal(lowered.subagents.maxDepth, 1);
  assert.equal(lowered.subagents.maxConcurrent, 1);
});

test("write merges a patch onto the current values", async () => {
  await withStore(async (store) => {
    await store.write({ permissionMode: "observer" });
    const next = await store.write({ subagents: { maxDepth: 1 } });
    assert.equal(next.permissionMode, "observer");
    assert.equal(next.subagents.maxDepth, 1);
    // The untouched sibling keeps its value.
    assert.equal(next.subagents.maxConcurrent, DEFAULT_SETTINGS.subagents.maxConcurrent);
    assert.deepEqual(await store.read(), next);
  });
});

test("write lands atomically — the file is always readable JSON", async () => {
  await withStore(async (store) => {
    await Promise.all([
      store.write({ permissionMode: "auto" }),
      store.write({ instructionsBudget: 1234 }),
    ]);
    const raw = await fs.readFile(store.file, "utf8");
    const parsed = JSON.parse(raw);
    assert.equal(parsed.instructionsBudget, 1234);
    assert.equal(parsed.permissionMode, "auto");
  });
});
