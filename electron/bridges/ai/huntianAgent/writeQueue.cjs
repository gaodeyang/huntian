"use strict";

/**
 * HuntianAgent write discipline (huntianAgent.md §write-discipline):
 *  - writes are serialized per directory, so concurrent windows doing
 *    read-modify-write on plan.json / todo.json cannot lose updates;
 *  - JSON files are written atomically (tmp + rename) — a half-written
 *    record must never be observable;
 *  - NDJSON bodies append, and fsync is batched on a 2 s timer: losing the
 *    last audit line is recoverable, a stalled event loop is not.
 */

const fs = require("node:fs/promises");
const path = require("node:path");
const { randomBytes } = require("node:crypto");

const FSYNC_BATCH_INTERVAL_MS = 2000;

const queues = new Map();
const dirtyPaths = new Set();
let fsyncTimer = null;

/** Runs `task` after every previously queued task for the same directory. */
function enqueueForDirectory(dirPath, task) {
  const key = path.resolve(dirPath);
  const previous = queues.get(key) ?? Promise.resolve();
  const run = previous.then(task, task);
  const tail = run.then(() => undefined, () => undefined);
  queues.set(key, tail);
  void tail.then(() => {
    if (queues.get(key) === tail) queues.delete(key);
  });
  return run;
}

async function flushPendingFsyncs() {
  const paths = [...dirtyPaths];
  dirtyPaths.clear();
  for (const filePath of paths) {
    try {
      const handle = await fs.open(filePath, "r+");
      try {
        await handle.sync();
      } finally {
        await handle.close();
      }
    } catch {
      // The file may already be gone (session GC); a missed fsync is not fatal.
    }
  }
}

function scheduleFsync() {
  if (fsyncTimer !== null) return;
  fsyncTimer = setTimeout(() => {
    fsyncTimer = null;
    void flushPendingFsyncs();
  }, FSYNC_BATCH_INTERVAL_MS);
  fsyncTimer.unref?.();
}

async function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.writeFile(tmpPath, JSON.stringify(data, null, 2), "utf8");
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function writeTextAtomic(filePath, text) {
  const tmpPath = `${filePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  try {
    await fs.writeFile(tmpPath, text, "utf8");
    await fs.rename(tmpPath, filePath);
  } catch (error) {
    await fs.rm(tmpPath, { force: true }).catch(() => {});
    throw error;
  }
}

async function readJsonFile(filePath) {
  try {
    return JSON.parse(await fs.readFile(filePath, "utf8"));
  } catch (error) {
    if (error && error.code === "ENOENT") return undefined;
    throw error;
  }
}

async function appendNdjson(filePath, records) {
  if (!Array.isArray(records) || records.length === 0) return;
  await fs.mkdir(path.dirname(filePath), { recursive: true });
  const payload = records.map((record) => JSON.stringify(record)).join("\n") + "\n";
  await fs.appendFile(filePath, payload, "utf8");
  dirtyPaths.add(filePath);
  scheduleFsync();
}

module.exports = {
  enqueueForDirectory,
  writeJsonAtomic,
  writeTextAtomic,
  readJsonFile,
  appendNdjson,
  flushPendingFsyncs,
  FSYNC_BATCH_INTERVAL_MS,
};
