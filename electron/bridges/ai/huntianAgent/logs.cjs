"use strict";

/**
 * logs/ — diagnostics only (huntianAgent.md §logs). Daily files
 * `YYYY-MM-DD.log`, 7-day retention, and a hard content rule: NO tool
 * arguments and NO memory content ever reach these lines. The `meta`
 * payload still passes the redaction funnel as a safety net, but callers
 * must log outcomes and identifiers, never payloads.
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const { enqueueForDirectory } = require("./writeQueue.cjs");
const { redactValueDeep } = require("./redaction.cjs");

const LOG_RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;
const LOG_FILE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})\.log$/u;
const LEVELS = new Set(["debug", "info", "warn", "error"]);

function dayString(now) {
  return new Date(now).toISOString().slice(0, 10);
}

function formatLine(now, level, area, message, meta) {
  const parts = [
    new Date(now).toISOString(),
    (LEVELS.has(level) ? level : "info").toUpperCase().padEnd(5),
    `[${area}]`,
    message,
  ];
  if (meta !== undefined && meta !== null) {
    let serialized;
    try {
      serialized = JSON.stringify(redactValueDeep(meta));
    } catch {
      serialized = "[unserializable]";
    }
    if (serialized !== undefined) parts.push(serialized);
  }
  return parts.join(" ") + "\n";
}

function createDiagnosticsLog({ root, clock = Date.now, retentionDays = LOG_RETENTION_DAYS }) {
  const logsDir = path.join(root, "logs");

  async function log(level, area, message, meta) {
    const now = clock();
    const line = formatLine(now, level, area, message, meta);
    const file = path.join(logsDir, `${dayString(now)}.log`);
    await enqueueForDirectory(logsDir, async () => {
      await fs.mkdir(logsDir, { recursive: true });
      await fs.appendFile(file, line, "utf8");
    });
  }

  const info = (area, message, meta) => log("info", area, message, meta);
  const warn = (area, message, meta) => log("warn", area, message, meta);
  const error = (area, message, meta) => log("error", area, message, meta);
  const debug = (area, message, meta) => log("debug", area, message, meta);

  /** Deletes daily files older than the retention window (by FILENAME date,
   * so an injectable clock ages files without touching mtimes). */
  async function pruneOldLogs({ now = clock() } = {}) {
    let names;
    try {
      names = await fs.readdir(logsDir);
    } catch (error_) {
      if (error_ && error_.code === "ENOENT") return [];
      throw error_;
    }
    const cutoff = now - retentionDays * DAY_MS;
    const pruned = [];
    for (const name of names) {
      const match = LOG_FILE_PATTERN.exec(name);
      if (!match) continue; // foreign file: leave alone
      const day = Date.UTC(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
      if (Number.isNaN(day) || day >= cutoff) continue;
      await fs.rm(path.join(logsDir, name), { force: true });
      pruned.push(name);
    }
    return pruned;
  }

  return { log, info, warn, error, debug, pruneOldLogs, logsDir };
}

module.exports = {
  createDiagnosticsLog,
  formatLine,
  dayString,
  LOG_RETENTION_DAYS,
  LOG_FILE_PATTERN,
};
