"use strict";

/**
 * INSTRUCTIONS.md — the human-owned standing prompt (huntianAgent.md
 * §instructions). Rules:
 *  - the agent NEVER edits or rejects this file; only the user (settings UI
 *    or a text editor) writes it;
 *  - it is read fresh every turn — no caching, edits apply immediately;
 *  - injection is soft-capped at settings.instructionsBudget characters.
 *    Over-budget text is truncated with a VISIBLE marker so the model knows
 *    the user's instructions were cut, and the file on disk is never
 *    modified by the cap.
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const { enqueueForDirectory, writeTextAtomic } = require("./writeQueue.cjs");

const INSTRUCTIONS_FILE_NAME = "INSTRUCTIONS.md";
const TRUNCATION_MARKER = "[instructions truncated]";

/** Caps `text` to `budget` characters INCLUDING the marker + its newline. */
function truncateToBudget(text, budget) {
  if (typeof text !== "string" || text.length <= budget) return text;
  const keep = Math.max(0, budget - TRUNCATION_MARKER.length - 1);
  return `${text.slice(0, keep)}\n${TRUNCATION_MARKER}`;
}

function createInstructionsStore({ root, getSettings = () => ({}) }) {
  const file = path.join(root, INSTRUCTIONS_FILE_NAME);

  /** Raw file contents, or null when the file does not exist. */
  async function read() {
    try {
      return await fs.readFile(file, "utf8");
    } catch (error) {
      if (error && error.code === "ENOENT") return null;
      throw error;
    }
  }

  /** User-facing write (settings UI). Queued + atomic like every other write. */
  async function write(text) {
    await enqueueForDirectory(root, () => writeTextAtomic(file, String(text ?? "")));
  }

  /**
   * The injection block for one turn: trimmed text, or null when there is
   * nothing to inject (missing file / empty file / whitespace only).
   */
  async function buildInjection({ budget } = {}) {
    const settings = (typeof getSettings === "function" ? await getSettings() : getSettings) ?? {};
    const requested = Number(budget ?? settings.instructionsBudget);
    const cap = Number.isFinite(requested) && requested > 0 ? requested : 4000;
    const raw = await read();
    if (raw === null) return null;
    const text = raw.trim();
    if (!text) return null;
    return truncateToBudget(text, cap);
  }

  return { read, write, buildInjection, file, TRUNCATION_MARKER };
}

module.exports = {
  createInstructionsStore,
  truncateToBudget,
  TRUNCATION_MARKER,
  INSTRUCTIONS_FILE_NAME,
};
