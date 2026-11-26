"use strict";

/**
 * memory/audit/<chatSessionId>.ndjson — the immutable execution audit
 * (huntianAgent.md §sessions, §exports). The audit deliberately outlives the
 * chat session: deleting sessions/<id>/ never touches it; a 90-day prune and
 * a 10 MB per-file rotation bound the disk instead.
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const {
  appendNdjson,
  enqueueForDirectory,
} = require("./writeQueue.cjs");
const { assertSafeSessionId } = require("./sessionStore.cjs");

const MAX_AUDIT_FILE_BYTES = 10 * 1024 * 1024;
const AUDIT_PRUNE_DAYS = 90;
const AUDIT_PRUNE_MS = AUDIT_PRUNE_DAYS * 24 * 60 * 60 * 1000;

function createAuditLog({ root, maxFileBytes = MAX_AUDIT_FILE_BYTES, pruneMs = AUDIT_PRUNE_MS }) {
  const auditDir = path.join(root, "memory", "audit");
  const exportsDir = path.join(root, "exports");

  const auditFile = (chatSessionId) => path.join(auditDir, `${assertSafeSessionId(chatSessionId)}.ndjson`);

  async function rotateIfOversize(chatSessionId) {
    const file = auditFile(chatSessionId);
    try {
      const stats = await fs.stat(file);
      if (stats.size <= maxFileBytes) return false;
      await fs.rename(file, `${file.replace(/\.ndjson$/, "")}.${Date.now()}.ndjson`);
      return true;
    } catch (error) {
      if (error && error.code === "ENOENT") return false;
      throw error;
    }
  }

  async function append(chatSessionId, records) {
    if (!Array.isArray(records) || records.length === 0) return { ok: true, appended: 0 };
    return enqueueForDirectory(auditDir, async () => {
      await rotateIfOversize(chatSessionId);
      await appendNdjson(auditFile(chatSessionId), records);
      return { ok: true, appended: records.length };
    });
  }

  async function read(chatSessionId) {
    let content;
    try {
      content = await fs.readFile(auditFile(chatSessionId), "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
    const records = [];
    for (const line of content.split("\n")) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        records.push(JSON.parse(trimmed));
      } catch {
        // A torn last line (pre-fsync crash) is recoverable — skip it.
      }
    }
    return records;
  }

  /**
   * Writes a bundle into exports/ and records the export itself as an audit
   * event — exporting is a security-relevant action (huntianAgent.md §exports).
   */
  async function exportTo(chatSessionId, now = Date.now()) {
    const records = await read(chatSessionId);
    await append(chatSessionId, [{
      id: `audit_export_${now}`,
      chatSessionId,
      seq: -1,
      at: now,
      kind: "export",
      recordCount: records.length,
    }]);
    await fs.mkdir(exportsDir, { recursive: true });
    const filePath = path.join(
      exportsDir,
      `${assertSafeSessionId(chatSessionId)}-${now}.audit.ndjson`,
    );
    const all = await read(chatSessionId);
    const payload = all.map((record) => JSON.stringify(record)).join("\n") + "\n";
    await fs.writeFile(filePath, payload, "utf8");
    return { ok: true, filePath, recordCount: all.length };
  }

  /** 90-day prune by mtime; rotated segments are pruned with the same rule. */
  async function pruneOldAudits(now = Date.now()) {
    let names;
    try {
      names = await fs.readdir(auditDir);
    } catch (error) {
      if (error && error.code === "ENOENT") return { ok: true, removed: 0 };
      throw error;
    }
    let removed = 0;
    for (const name of names) {
      if (!name.endsWith(".ndjson")) continue;
      const file = path.join(auditDir, name);
      try {
        const stats = await fs.stat(file);
        if (now - stats.mtimeMs > pruneMs) {
          await fs.rm(file, { force: true });
          removed += 1;
        }
      } catch {
        // Stat/rm races with another window are not fatal.
      }
    }
    return { ok: true, removed };
  }

  return { auditDir, exportsDir, append, read, exportTo, pruneOldAudits, maxFileBytes, pruneMs };
}

module.exports = { createAuditLog, MAX_AUDIT_FILE_BYTES, AUDIT_PRUNE_DAYS };
