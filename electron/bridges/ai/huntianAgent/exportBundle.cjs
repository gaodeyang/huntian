"use strict";

/**
 * exports/ — human-readable export bundles (huntianAgent.md §exports).
 * Every bundle passes the redaction funnel on the way out (entries are
 * already redacted at write time; this is defense in depth for anything a
 * hand edit or an older version slipped in), and the export action itself
 * is audited: who exported, when, how much.
 */

const path = require("node:path");

const { enqueueForDirectory, writeTextAtomic } = require("./writeQueue.cjs");
const { redactSecrets } = require("./redaction.cjs");

function formatEntry(entry) {
  const flags = [];
  if (entry.superseded) flags.push("superseded");
  if (entry.expired) flags.push("expired");
  if (entry.pinned) flags.push("pinned");
  const lines = [
    `### ${entry.description}`,
    "",
    `- id: \`${entry.id}\``,
    `- kind: ${entry.kind}  confidence: ${entry.confidence}  rev: ${entry.rev}  hits: ${entry.hits}${flags.length ? `  (${flags.join(", ")})` : ""}`,
  ];
  if (entry.source?.at) lines.push(`- recorded: ${new Date(entry.source.at).toISOString()}`);
  if (entry.expiresAt) lines.push(`- expires: ${new Date(entry.expiresAt).toISOString()}`);
  lines.push("", entry.body, "");
  return lines.join("\n");
}

function renderBundle(partitions, exportedAt) {
  const sections = [
    `# HuntianAgent memory export`,
    "",
    `Exported: ${new Date(exportedAt).toISOString()}`,
    "",
  ];
  let entryCount = 0;
  for (const partition of partitions) {
    sections.push(`## ${partition.heading}`, "");
    if (partition.entries.length === 0) {
      sections.push("_no entries_", "");
      continue;
    }
    for (const entry of partition.entries) {
      sections.push(formatEntry(entry));
      entryCount += 1;
    }
  }
  return { text: sections.join("\n"), entryCount };
}

function createExportBundle({ root, memoryStore, auditLog, clock = Date.now }) {
  const exportsDir = path.join(root, "exports");

  /**
   * Exports memory partitions to `exports/memory-export-<ts>.md`.
   * @param {{chatSessionId?: string, target?: string, now?: number}} options
   */
  async function exportMemory({ chatSessionId, target, now = clock() } = {}) {
    const partitions = await memoryStore.list(target);
    const { text, entryCount } = renderBundle(partitions, now);
    const bundle = redactSecrets(text);

    const fileName = `memory-export-${now}.md`;
    const filePath = path.join(exportsDir, fileName);
    await enqueueForDirectory(exportsDir, () => writeTextAtomic(filePath, bundle));

    // The export itself is an auditable event (auditLog.exportTo precedent).
    const auditSessionId = chatSessionId ?? "system";
    await auditLog.append(auditSessionId, [{
      id: `memory_export_${now}`,
      chatSessionId: auditSessionId,
      seq: -1,
      at: now,
      kind: "export",
      scope: "memory",
      partitionCount: partitions.length,
      entryCount,
      file: fileName,
    }]);

    return { ok: true, filePath, fileName, partitionCount: partitions.length, entryCount };
  }

  return { exportMemory, exportsDir };
}

module.exports = { createExportBundle, renderBundle, formatEntry };
