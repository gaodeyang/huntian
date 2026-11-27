"use strict";

/**
 * settings.json — the single authority for agent-domain config
 * (huntianAgent.md §settings.json). The renderer's localStorage keeps UI
 * preferences only; two sources for one value is how configs drift.
 *
 * Reads merge over the defaults, so a partial file never loses a default.
 * Writes go through the per-directory write queue and land atomically.
 */

const path = require("node:path");

const { enqueueForDirectory, readJsonFile, writeJsonAtomic } = require("./writeQueue.cjs");

const DEFAULT_SETTINGS = Object.freeze({
  v: 1,
  permissionMode: "confirm",
  memory: {
    enabled: true,
    userIndexBudget: 1375,
    hostIndexBudget: 2200,
    recallTopN: 8,
  },
  instructionsBudget: 4000,
  subagents: {
    maxDepth: 2,
    maxConcurrent: 3,
  },
});

function clampPositiveInt(value, fallback) {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  const rounded = Math.floor(value);
  return rounded > 0 ? rounded : fallback;
}

function mergeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};
  const memory = source.memory && typeof source.memory === "object" ? source.memory : {};
  const subagents = source.subagents && typeof source.subagents === "object" ? source.subagents : {};
  return {
    v: 1,
    permissionMode: typeof source.permissionMode === "string"
      ? source.permissionMode
      : DEFAULT_SETTINGS.permissionMode,
    memory: {
      enabled: typeof memory.enabled === "boolean" ? memory.enabled : DEFAULT_SETTINGS.memory.enabled,
      userIndexBudget: clampPositiveInt(memory.userIndexBudget, DEFAULT_SETTINGS.memory.userIndexBudget),
      hostIndexBudget: clampPositiveInt(memory.hostIndexBudget, DEFAULT_SETTINGS.memory.hostIndexBudget),
      recallTopN: clampPositiveInt(memory.recallTopN, DEFAULT_SETTINGS.memory.recallTopN),
    },
    instructionsBudget: clampPositiveInt(source.instructionsBudget, DEFAULT_SETTINGS.instructionsBudget),
    subagents: {
      // The depth ceiling is a hard limit — a file may lower it, never raise it
      // past the compiled-in ceiling.
      maxDepth: Math.min(
        clampPositiveInt(subagents.maxDepth, DEFAULT_SETTINGS.subagents.maxDepth),
        DEFAULT_SETTINGS.subagents.maxDepth,
      ),
      maxConcurrent: Math.min(
        clampPositiveInt(subagents.maxConcurrent, DEFAULT_SETTINGS.subagents.maxConcurrent),
        DEFAULT_SETTINGS.subagents.maxConcurrent,
      ),
    },
  };
}

function createSettingsStore({ root }) {
  const settingsFile = path.join(root, "settings.json");

  async function read() {
    return mergeSettings(await readJsonFile(settingsFile));
  }

  /**
   * Writes a partial patch on top of the current values.
   *
   * The read-modify-write runs inside the directory queue: two windows
   * patching different keys must not lose each other's update.
   */
  async function write(patch) {
    return enqueueForDirectory(root, async () => {
      const current = await read();
      const source = patch && typeof patch === "object" ? patch : {};
      const next = mergeSettings({
        ...current,
        ...source,
        memory: { ...current.memory, ...(source.memory ?? {}) },
        subagents: { ...current.subagents, ...(source.subagents ?? {}) },
      });
      await writeJsonAtomic(settingsFile, next);
      return next;
    });
  }

  return { read, write, file: settingsFile };
}

module.exports = {
  DEFAULT_SETTINGS,
  createSettingsStore,
  mergeSettings,
};
