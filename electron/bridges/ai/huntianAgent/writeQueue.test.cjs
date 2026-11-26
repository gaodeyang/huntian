"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  enqueueForDirectory,
  writeJsonAtomic,
  readJsonFile,
  appendNdjson,
  flushPendingFsyncs,
} = require("./writeQueue.cjs");

async function withTempDir(run) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-write-queue-"));
  try {
    return await run(dir);
  } finally {
    await fs.rm(dir, { recursive: true, force: true });
  }
}

test("enqueueForDirectory serializes tasks for the same directory", async () => {
  const order = [];
  const slow = enqueueForDirectory("/huntian-queue-a", async () => {
    order.push("first:start");
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push("first:end");
  });
  const fast = enqueueForDirectory("/huntian-queue-a", async () => {
    order.push("second");
  });
  await Promise.all([slow, fast]);
  assert.deepEqual(order, ["first:start", "first:end", "second"]);
});

test("enqueueForDirectory does not serialize across different directories", async () => {
  const order = [];
  const slow = enqueueForDirectory("/huntian-queue-b", async () => {
    order.push("b:start");
    await new Promise((resolve) => setTimeout(resolve, 30));
    order.push("b:end");
  });
  const other = enqueueForDirectory("/huntian-queue-c", async () => {
    order.push("c");
  });
  await Promise.all([slow, other]);
  assert.equal(order[0], "b:start");
  assert.ok(order.includes("c") && order.indexOf("c") < order.indexOf("b:end"));
});

test("a failing task does not block later tasks in the same directory", async () => {
  const failing = enqueueForDirectory("/huntian-queue-d", async () => {
    throw new Error("boom");
  });
  await assert.rejects(failing, /boom/);
  const next = await enqueueForDirectory("/huntian-queue-d", async () => "ran");
  assert.equal(next, "ran");
});

test("writeJsonAtomic writes valid JSON, creates parents and leaves no tmp files", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "nested", "deep", "plan.json");
    await writeJsonAtomic(file, { plan: { id: "p1" }, ownerWindowId: 3 });
    const parsed = JSON.parse(await fs.readFile(file, "utf8"));
    assert.deepEqual(parsed, { plan: { id: "p1" }, ownerWindowId: 3 });
    const leftovers = (await fs.readdir(path.dirname(file))).filter((n) => n.endsWith(".tmp"));
    assert.deepEqual(leftovers, []);
  });
});

test("readJsonFile returns undefined for a missing file", async () => {
  await withTempDir(async (dir) => {
    assert.equal(await readJsonFile(path.join(dir, "missing.json")), undefined);
  });
});

test("appendNdjson appends one JSON object per line and flushPendingFsyncs is safe", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "audit", "s1.ndjson");
    await appendNdjson(file, [{ id: "a" }, { id: "b" }]);
    await appendNdjson(file, [{ id: "c" }]);
    const content = await fs.readFile(file, "utf8");
    assert.equal(content, '{"id":"a"}\n{"id":"b"}\n{"id":"c"}\n');
    await flushPendingFsyncs();
    // A second flush with nothing dirty (and a flush of a deleted file) must not throw.
    await fs.rm(file, { force: true });
    await appendNdjson(file, [{ id: "d" }]);
    await fs.rm(file, { force: true });
    await flushPendingFsyncs();
  });
});

test("appendNdjson ignores empty record lists", async () => {
  await withTempDir(async (dir) => {
    const file = path.join(dir, "empty.ndjson");
    await appendNdjson(file, []);
    await assert.rejects(fs.stat(file), { code: "ENOENT" });
  });
});
