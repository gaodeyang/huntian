"use strict";

/**
 * agents/<name>.md — subagent role definitions (huntianAgent.md §agents/).
 *
 * The claude custom-agent shape: YAML-ish frontmatter (name, description,
 * tools, maxDepth) plus a markdown body that is the role the child plays.
 *
 * "Definitions propose, the engine disposes" — a definition can only ever
 * NARROW:
 *  - effective tools = definition.tools ∩ parent.allowedCapabilityIds;
 *  - maxDepth = min(definition.maxDepth, settings.subagents.maxDepth);
 *  - a definition naming an unknown capability loads with that entry dropped
 *    (logged), never fails the spawn.
 */

const fs = require("node:fs/promises");
const path = require("node:path");

const AGENT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

const DEFAULT_MAX_DEPTH = 1;
const HARD_MAX_DEPTH = 2;

/**
 * A deliberately small YAML subset: `key: value`, inline `[a, b]` lists and
 * block `- item` lists. Anything else is ignored rather than guessed at.
 */
function parseFrontmatter(text) {
  const normalized = String(text ?? "").replace(/^\uFEFF/, "").replace(/\r\n/g, "\n");
  const match = normalized.match(/^---\n([\s\S]*?)\n---\n?([\s\S]*)$/);
  if (!match) return { data: {}, body: normalized };
  const [, frontmatter, body] = match;
  const data = {};
  let currentKey = null;
  for (const rawLine of frontmatter.split("\n")) {
    const line = rawLine.replace(/\s+$/, "");
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listItem = line.match(/^\s*-\s+(.*)$/);
    if (listItem && currentKey) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(unquote(listItem[1].trim()));
      continue;
    }
    const pair = line.match(/^([A-Za-z0-9_.-]+)\s*:\s*(.*)$/);
    if (!pair) continue;
    const [, key, rawValue] = pair;
    const value = rawValue.trim();
    if (!value) {
      currentKey = key;
      data[key] = [];
      continue;
    }
    currentKey = null;
    if (value.startsWith("[") && value.endsWith("]")) {
      data[key] = value
        .slice(1, -1)
        .split(",")
        .map(entry => unquote(entry.trim()))
        .filter(entry => entry.length > 0);
      continue;
    }
    data[key] = unquote(value);
  }
  return { data, body: body.replace(/^\n+/, "") };
}

function unquote(value) {
  const trimmed = String(value ?? "").trim();
  if (
    trimmed.length >= 2
    && ((trimmed.startsWith('"') && trimmed.endsWith('"'))
      || (trimmed.startsWith("'") && trimmed.endsWith("'")))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function toStringList(value) {
  if (Array.isArray(value)) {
    return value.map(entry => String(entry).trim()).filter(entry => entry.length > 0);
  }
  if (typeof value === "string" && value.trim()) {
    return value.split(",").map(entry => entry.trim()).filter(entry => entry.length > 0);
  }
  return [];
}

/** Parses one `agents/<name>.md` file into a definition. */
function parseAgentDefinition(markdown, fallbackName) {
  const { data, body } = parseFrontmatter(markdown);
  const name = typeof data.name === "string" && data.name.trim()
    ? data.name.trim()
    : String(fallbackName ?? "");
  const maxDepthRaw = Number(data.maxDepth);
  return {
    name,
    description: typeof data.description === "string" ? data.description.trim() : "",
    tools: toStringList(data.tools),
    ...(Number.isFinite(maxDepthRaw) && maxDepthRaw > 0 ? { maxDepth: Math.floor(maxDepthRaw) } : {}),
    instruction: body.trim(),
  };
}

function createAgentDefinitionStore({ root, knownCapabilityIds }) {
  const agentsRoot = path.join(root, "agents");

  const definitionFile = (name) => path.join(agentsRoot, `${name}.md`);

  async function readDefinition(name) {
    if (!AGENT_NAME_PATTERN.test(String(name ?? ""))) return undefined;
    let markdown;
    try {
      markdown = await fs.readFile(definitionFile(name), "utf8");
    } catch {
      return undefined;
    }
    const definition = parseAgentDefinition(markdown, name);
    return { ...definition, name: definition.name || name };
  }

  async function listDefinitions() {
    let entries;
    try {
      entries = await fs.readdir(agentsRoot);
    } catch {
      return [];
    }
    const definitions = [];
    for (const entry of entries) {
      if (!entry.endsWith(".md")) continue;
      const name = entry.slice(0, -3);
      if (!AGENT_NAME_PATTERN.test(name)) continue;
      const definition = await readDefinition(name);
      if (definition) definitions.push(definition);
    }
    definitions.sort((left, right) => left.name.localeCompare(right.name));
    return definitions;
  }

  /**
   * Narrows a definition against the parent's caps and the settings ceiling.
   * Unknown capability ids are dropped with a log, never an error.
   */
  function resolveDefinition(definition, { parentCapabilityIds, maxDepthCeiling }) {
    const known = knownCapabilityIds instanceof Set
      ? knownCapabilityIds
      : new Set(knownCapabilityIds ?? []);
    const parent = new Set(parentCapabilityIds ?? []);
    const unknownTools = [];
    const droppedTools = [];
    const allowedCapabilityIds = [];
    for (const capabilityId of definition.tools) {
      if (known.size > 0 && !known.has(capabilityId)) {
        unknownTools.push(capabilityId);
        console.warn(`[huntian-AI] agent definition "${definition.name}" names unknown capability "${capabilityId}" — dropped.`);
        continue;
      }
      if (!parent.has(capabilityId)) {
        droppedTools.push(capabilityId);
        continue;
      }
      allowedCapabilityIds.push(capabilityId);
    }
    const declaredDepth = definition.maxDepth ?? DEFAULT_MAX_DEPTH;
    const ceiling = typeof maxDepthCeiling === "number" && maxDepthCeiling > 0
      ? maxDepthCeiling
      : HARD_MAX_DEPTH;
    return {
      definition: { ...definition, tools: allowedCapabilityIds },
      allowedCapabilityIds,
      maxDepth: Math.min(declaredDepth, ceiling),
      droppedTools,
      unknownTools,
    };
  }

  return { readDefinition, listDefinitions, resolveDefinition };
}

module.exports = {
  AGENT_NAME_PATTERN,
  DEFAULT_MAX_DEPTH,
  HARD_MAX_DEPTH,
  createAgentDefinitionStore,
  parseAgentDefinition,
  parseFrontmatter,
};
