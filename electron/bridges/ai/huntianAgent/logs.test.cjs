"use strict";

// logs/ (huntianAgent.md §logs): daily files, ISO line format, meta through
// the redaction funnel, and a 7-day retention prune keyed off FILENAME dates
// so it works with an injectable clock.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { createDiagnosticsLog, formatLine, dayString } = require("./logs.cjs");

const T0 = Date.UTC(2026, 10, 27, 12, 0, 0); // 2026-11-27T12:00:00Z
const DAY = 24 * 60 * 60 * 1000;

async function makeLog(now = T0) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-logs-"));
  const log = createDiagnosticsLog({ root, clock: () => now });
  return { root, log, logsDir: path.join(root, "logs") };
}

test("lines land in the daily file named after the clock", async () => {
  const { logsDir, log } = await makeLog();
  await log.info("memory", "propose accepted", { id: "mem_1", target: "user" });
  await log.warn("scope", "ambiguous scope");

  const file = path.join(logsDir, "2026-11-27.log");
  const lines = (await fs.readFile(file, "utf8")).trim().split("\n");
  assert.equal(lines.length, 2);
  assert.match(lines[0], /^2026-11-27T12:00:00\.000Z INFO \s?\[memory\] propose accepted /u);
  assert.match(lines[0], /"id":"mem_1"/u);
  assert.match(lines[1], /^2026-11-27T12:00:00\.000Z WARN \s?\[scope\] ambiguous scope$/u);
});

test("the day rolls over with the clock", async () => {
  const { root, logsDir } = await makeLog();
  let now = T0;
  const log = createDiagnosticsLog({ root, clock: () => now });
  await log.info("a", "before midnight");
  now = T0 + DAY;
  await log.info("a", "after midnight");

  await fs.access(path.join(logsDir, "2026-11-27.log"));
  await fs.access(path.join(logsDir, "2026-11-28.log"));
});

test("meta passes the redaction funnel; secrets never hit the log", async () => {
  const { logsDir, log } = await makeLog();
  await log.error("auth", "connect failed", {
    hostId: "h_1",
    password: "hunter2",
    note: "token=ghp_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789ab",
  });
  const text = await fs.readFile(path.join(logsDir, "2026-11-27.log"), "utf8");
  assert.ok(!text.includes("hunter2"), "isSecretKey fields masked");
  assert.match(text, /"password":"\[REDACTED\]"/u);
  assert.match(text, /"hostId":"h_1"/u, "non-secret meta survives");
});

test("unserializable meta does not break logging", async () => {
  const { logsDir, log } = await makeLog();
  const circular = { name: "x" };
  circular.self = circular;
  await log.info("edge", "circular meta", circular);
  const text = await fs.readFile(path.join(logsDir, "2026-11-27.log"), "utf8");
  assert.match(text, /\[unserializable\]/u);
});

test("pruneOldLogs deletes by filename date, keeps the window, ignores foreign files", async () => {
  const { logsDir, log } = await makeLog(T0);
  await fs.mkdir(logsDir, { recursive: true });
  // 10 days old, 6 days old, exactly 7 days old, today, plus a foreign file.
  for (const name of ["2026-11-17.log", "2026-11-21.log", "2026-11-20.log", "2026-11-27.log", "notes.txt"]) {
    await fs.writeFile(path.join(logsDir, name), "x", "utf8");
  }

  const pruned = await log.pruneOldLogs();
  assert.deepEqual(pruned.sort(), ["2026-11-17.log", "2026-11-20.log"]);
  const remaining = (await fs.readdir(logsDir)).sort();
  assert.deepEqual(remaining, ["2026-11-21.log", "2026-11-27.log", "notes.txt"]);
});

test("pruneOldLogs on a missing logs dir is a no-op", async () => {
  const { log } = await makeLog();
  assert.deepEqual(await log.pruneOldLogs(), []);
});

test("formatLine and dayString pure helpers", () => {
  assert.equal(dayString(T0), "2026-11-27");
  assert.equal(formatLine(T0, "info", "area", "msg"), "2026-11-27T12:00:00.000Z INFO  [area] msg\n");
  assert.equal(formatLine(T0, "shout", "area", "msg"), "2026-11-27T12:00:00.000Z INFO  [area] msg\n", "unknown level falls back to info");
  assert.equal(formatLine(T0, "debug", "area", "msg", null), "2026-11-27T12:00:00.000Z DEBUG [area] msg\n");
});
