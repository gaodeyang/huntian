"use strict";

// exports/ (huntianAgent.md §exports): the memory export bundle is markdown,
// passes the redaction funnel even for hand-planted raw secrets, and the
// export action itself lands in the audit log.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { createExportBundle } = require("./exportBundle.cjs");
const { createMemoryStore, normalizeEntry, serializeEntryFile } = require("./memoryStore.cjs");
const { createAuditLog } = require("./auditLog.cjs");
const { mergeSettings } = require("./settings.cjs");
const { scopeFromIp } = require("./scopeKey.cjs");

const T0 = Date.UTC(2026, 10, 27);

async function makeEnv() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-export-"));
  const memoryStore = createMemoryStore({ root, getSettings: () => mergeSettings(undefined), clock: () => T0 });
  const auditLog = createAuditLog({ root });
  const bundle = createExportBundle({ root, memoryStore, auditLog, clock: () => T0 });
  return { root, memoryStore, auditLog, bundle };
}

function hostScope(ip) {
  const scope = scopeFromIp(ip);
  return { ...scope, serverIp: scope.canonical, source: "ssh-connection", resolvedAt: T0 };
}

function proposal(overrides = {}) {
  return {
    target: "user",
    kind: "procedure",
    description: "restart web with systemctl",
    body: "Use `systemctl restart web`, never nginx reload.",
    confidence: 0.8,
    source: { agentId: "huntian", chatSessionId: "cs_1", turnId: "tn_1" },
    ...overrides,
  };
}

test("exportMemory writes a markdown bundle covering every partition", async () => {
  const { root, memoryStore, bundle } = await makeEnv();
  const scope = hostScope("10.0.0.9");
  await memoryStore.bindHost({ hostId: "h_9", hostLabel: "web09", scope, hostname: "web09" });
  assert.equal((await memoryStore.propose(proposal())).accepted, true);
  assert.equal((await memoryStore.propose(proposal({
    target: scope.scopeKey,
    scope,
    description: "web09 disk cleanup",
    body: "journalctl --vacuum-time=7d frees the log partition.",
  }))).accepted, true);

  const result = await bundle.exportMemory({ chatSessionId: "chat_1" });
  assert.equal(result.ok, true);
  assert.equal(result.entryCount, 2);
  assert.equal(result.partitionCount, 2);
  assert.equal(result.fileName, `memory-export-${T0}.md`);

  const text = await fs.readFile(result.filePath, "utf8");
  assert.match(text, /^# HuntianAgent memory export/u);
  assert.match(text, /Exported: 2026-11-27T00:00:00\.000Z/u);
  assert.match(text, /## user/u);
  assert.match(text, /### restart web with systemctl/u);
  assert.match(text, /systemctl restart web/u);
  assert.match(text, /### web09 disk cleanup/u);
  assert.ok(result.filePath.endsWith(path.join("exports", `memory-export-${T0}.md`)));
  await fs.access(path.join(root, "exports"));
});

test("the bundle funnel redacts even hand-planted raw secrets", async () => {
  const { root, bundle } = await makeEnv();
  // Simulate an entry written by an older version (or a hand edit) that
  // slipped past the write-time gate: plant it directly on disk.
  const memoriesDir = path.join(root, "memory", "user", "memories");
  await fs.mkdir(memoriesDir, { recursive: true });
  const entry = normalizeEntry({
    id: "mem_PLANTED0000000000",
    kind: "fact",
    description: "admin credential note",
    confidence: 0.5,
    rev: 1,
    hits: 0,
    source: { agentId: "huntian", at: T0 },
    expiresAt: null,
  }, "The admin password=hunter2 works on every box.", "mem_PLANTED0000000000.md");
  await fs.writeFile(path.join(memoriesDir, "mem_PLANTED0000000000.md"), serializeEntryFile(entry), "utf8");

  const result = await bundle.exportMemory();
  const text = await fs.readFile(result.filePath, "utf8");
  assert.ok(!text.includes("hunter2"), "raw secret must never reach the bundle");
  assert.match(text, /\[REDACTED\]/u);
});

test("the export action itself is audited (session id, or 'system' when absent)", async () => {
  const { memoryStore, auditLog, bundle } = await makeEnv();
  await memoryStore.propose(proposal());

  const withSession = await bundle.exportMemory({ chatSessionId: "chat_42", now: T0 });
  const records = await auditLog.read("chat_42");
  const exportRecord = records.find((r) => r.kind === "export");
  assert.ok(exportRecord, "export audited under the chat session");
  assert.equal(exportRecord.scope, "memory");
  assert.equal(exportRecord.entryCount, 1);
  assert.equal(exportRecord.chatSessionId, "chat_42");
  assert.equal(exportRecord.file, withSession.fileName);

  await bundle.exportMemory({ now: T0 + 1000 });
  const systemRecords = await auditLog.read("system");
  assert.ok(systemRecords.some((r) => r.kind === "export" && r.scope === "memory"), "anonymous export audited as 'system'");
});

test("target filters the export to one partition", async () => {
  const { memoryStore, bundle } = await makeEnv();
  const scope = hostScope("10.0.0.11");
  await memoryStore.bindHost({ hostId: "h_11", hostLabel: "db01", scope, hostname: "db01" });
  await memoryStore.propose(proposal());
  await memoryStore.propose(proposal({ target: scope.scopeKey, scope, description: "db01 backup", body: "pg_dump nightly at 02:00." }));

  const result = await bundle.exportMemory({ target: scope.scopeKey });
  assert.equal(result.partitionCount, 1);
  assert.equal(result.entryCount, 1);
  const text = await fs.readFile(result.filePath, "utf8");
  assert.match(text, /db01 backup/u);
  assert.ok(!text.includes("restart web with systemctl"), "user partition excluded");
});

test("an empty memory still produces a well-formed bundle", async () => {
  const { bundle } = await makeEnv();
  const result = await bundle.exportMemory();
  assert.equal(result.entryCount, 0);
  const text = await fs.readFile(result.filePath, "utf8");
  assert.match(text, /^# HuntianAgent memory export/u);
  assert.match(text, /_no entries_/u);
});
