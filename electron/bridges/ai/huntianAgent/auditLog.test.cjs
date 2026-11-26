"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { createAuditLog, MAX_AUDIT_FILE_BYTES, AUDIT_PRUNE_DAYS } = require("./auditLog.cjs");

async function withAuditLog(options, run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-audit-log-"));
  try {
    return await run(createAuditLog({ root, ...options }), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("defaults match the documented bounds", () => {
  assert.equal(MAX_AUDIT_FILE_BYTES, 10 * 1024 * 1024);
  assert.equal(AUDIT_PRUNE_DAYS, 90);
});

test("append + read round-trip; empty appends are no-ops", async () => {
  await withAuditLog({}, async (audit) => {
    assert.deepEqual(await audit.read("s1"), []);
    assert.deepEqual(await audit.append("s1", []), { ok: true, appended: 0 });
    await assert.rejects(fs.stat(path.join(audit.auditDir, "s1.ndjson")), { code: "ENOENT" });

    const records = [
      { id: "r1", chatSessionId: "s1", seq: 1, at: 1, kind: "tool-call" },
      { id: "r2", chatSessionId: "s1", seq: 2, at: 2, kind: "tool-result" },
    ];
    assert.deepEqual(await audit.append("s1", records), { ok: true, appended: 2 });
    await audit.append("s1", [{ id: "r3", chatSessionId: "s1", seq: 3, at: 3, kind: "step-end" }]);
    assert.deepEqual(await audit.read("s1"), [...records, { id: "r3", chatSessionId: "s1", seq: 3, at: 3, kind: "step-end" }]);
  });
});

test("read skips a torn last line but keeps earlier records", async () => {
  await withAuditLog({}, async (audit) => {
    await audit.append("s1", [{ id: "ok-1" }, { id: "ok-2" }]);
    await fs.appendFile(path.join(audit.auditDir, "s1.ndjson"), '{"id":"torn"', "utf8");
    assert.deepEqual(await audit.read("s1"), [{ id: "ok-1" }, { id: "ok-2" }]);
  });
});

test("append rotates the file once it exceeds maxFileBytes", async () => {
  await withAuditLog({ maxFileBytes: 100 }, async (audit) => {
    const big = (id) => ({ id, chatSessionId: "s1", kind: "tool-call", pad: "x".repeat(30) });
    await audit.append("s1", [big("r1"), big("r2"), big("r3")]);
    const before = (await fs.readdir(audit.auditDir)).filter((n) => n.endsWith(".ndjson"));
    assert.equal(before.length, 1);

    await audit.append("s1", [big("r4")]);
    const after = (await fs.readdir(audit.auditDir)).filter((n) => n.endsWith(".ndjson")).sort();
    assert.equal(after.length, 2);
    // The live file only holds post-rotation records; history survives in the segment.
    assert.deepEqual(await audit.read("s1"), [big("r4")]);
    const rotated = after.find((n) => n !== "s1.ndjson");
    assert.match(rotated, /^s1\.\d+\.ndjson$/);
    const rotatedContent = await fs.readFile(path.join(audit.auditDir, rotated), "utf8");
    assert.deepEqual(
      rotatedContent.trim().split("\n").map((line) => JSON.parse(line).id),
      ["r1", "r2", "r3"],
    );
  });
});

test("exportTo records the export as an audit event and writes the bundle", async () => {
  await withAuditLog({}, async (audit) => {
    await audit.append("s1", [{ id: "r1", kind: "tool-call" }, { id: "r2", kind: "tool-result" }]);
    const result = await audit.exportTo("s1", 555);
    assert.equal(result.ok, true);
    assert.equal(result.recordCount, 3);
    assert.equal(result.filePath, path.join(audit.exportsDir, "s1-555.audit.ndjson"));

    // The export itself is part of the immutable audit trail.
    const records = await audit.read("s1");
    assert.deepEqual(records[2], {
      id: "audit_export_555",
      chatSessionId: "s1",
      seq: -1,
      at: 555,
      kind: "export",
      recordCount: 2,
    });

    // The bundle contains every record, including the export event.
    const bundle = (await fs.readFile(result.filePath, "utf8")).trim().split("\n").map((l) => JSON.parse(l));
    assert.deepEqual(bundle, records);
  });
});

test("pruneOldAudits removes stale files (including rotated segments) by mtime", async () => {
  await withAuditLog({ pruneMs: 1000 }, async (audit) => {
    await audit.append("old", [{ id: "o1" }]);
    await audit.append("fresh", [{ id: "f1" }]);
    const oldFile = path.join(audit.auditDir, "old.ndjson");
    const past = new Date(Date.now() - 5000);
    await fs.utimes(oldFile, past, past);

    const result = await audit.pruneOldAudits();
    assert.deepEqual(result, { ok: true, removed: 1 });
    await assert.rejects(fs.stat(oldFile), { code: "ENOENT" });
    assert.deepEqual(await audit.read("fresh"), [{ id: "f1" }]);
  });
});

test("pruneOldAudits on a missing audit directory is a no-op", async () => {
  await withAuditLog({}, async (audit) => {
    assert.deepEqual(await audit.pruneOldAudits(), { ok: true, removed: 0 });
  });
});

test("session ids are sanitized before touching the filesystem", async () => {
  await withAuditLog({}, async (audit) => {
    await assert.rejects(audit.append("../evil", [{ id: "x" }]), /Invalid chat session id/);
    await assert.rejects(audit.read("../evil"), /Invalid chat session id/);
  });
});
