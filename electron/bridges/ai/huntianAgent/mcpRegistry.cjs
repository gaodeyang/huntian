"use strict";

/**
 * The MCP server registry (docs/huntian/spec.md §8.1).
 *
 * Registrations live in `HuntianAgent/mcp/servers.json` — human-owned and
 * hand editable. The file never holds a plaintext credential: an `env` or
 * `headers` value is either a literal (for a non-secret value) or a
 * `{ secretRef }` handle the main process resolves against the encrypted
 * vault at spawn/request time.
 *
 * The last successful `tools/list` result is cached at
 * `mcp/cache/<server>/tools.json`, so a server that is unreachable on a cold
 * start still registers its tools — badged as stale.
 */

const path = require("node:path");

const { enqueueForDirectory, readJsonFile, writeJsonAtomic } = require("./writeQueue.cjs");

const MAX_SERVERS = 32;
const MAX_TOOLS_PER_SERVER = 512;
const MAX_CACHE_BYTES = 4 * 1024 * 1024;
const SERVER_NAME_PATTERN = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;

class McpRegistryError extends Error {
  constructor(message, code = "invalid") {
    super(message);
    this.name = "McpRegistryError";
    this.code = code;
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

/**
 * A config value is either a literal string or a `{ secretRef }` handle.
 * Anything else is rejected: a number or an object that is not a handle
 * would have to be coerced, and coercion is how credentials end up half
 * resolved.
 */
function normalizeConfigValue(value, label) {
  if (typeof value === "string") return value;
  if (isPlainObject(value) && typeof value.secretRef === "string" && value.secretRef.length > 0) {
    return { secretRef: value.secretRef };
  }
  throw new McpRegistryError(`${label} must be a string or a { secretRef } handle.`);
}

function normalizeNameMap(value, label) {
  if (value === undefined || value === null) return undefined;
  if (!isPlainObject(value)) throw new McpRegistryError(`${label} must be an object.`);
  const entries = Object.entries(value);
  if (entries.length > 64) throw new McpRegistryError(`${label} has too many entries.`);
  const normalized = {};
  for (const [key, entry] of entries) {
    if (!key || key.length > 128) throw new McpRegistryError(`${label} has an invalid key.`);
    normalized[key] = normalizeConfigValue(entry, `${label}.${key}`);
  }
  return normalized;
}

/**
 * Validates one server registration. The result is the canonical shape that
 * is written back to disk, so a hand-edited file with extra keys does not
 * smuggle anything into the spawn.
 */
function normalizeServer(raw) {
  if (!isPlainObject(raw)) throw new McpRegistryError("A server registration must be an object.");
  const name = typeof raw.name === "string" ? raw.name.trim() : "";
  if (!SERVER_NAME_PATTERN.test(name)) {
    throw new McpRegistryError(
      "A server name must be 1-64 characters of letters, digits, underscore or dash.",
    );
  }
  const transport = raw.transport;
  if (transport !== "stdio" && transport !== "http") {
    throw new McpRegistryError(`Server "${name}" must use the "stdio" or "http" transport.`);
  }
  const server = { name, transport };
  if (transport === "stdio") {
    if (typeof raw.command !== "string" || !raw.command.trim()) {
      throw new McpRegistryError(`Server "${name}" needs a command.`);
    }
    server.command = raw.command.trim();
    if (raw.args !== undefined) {
      if (!Array.isArray(raw.args) || raw.args.some(arg => typeof arg !== "string")) {
        throw new McpRegistryError(`Server "${name}" has invalid arguments.`);
      }
      if (raw.args.length > 64) throw new McpRegistryError(`Server "${name}" has too many arguments.`);
      server.args = [...raw.args];
    } else {
      server.args = [];
    }
    const env = normalizeNameMap(raw.env, `Server "${name}" env`);
    if (env) server.env = env;
  } else {
    if (typeof raw.url !== "string" || !raw.url.trim()) {
      throw new McpRegistryError(`Server "${name}" needs a URL.`);
    }
    let parsed;
    try {
      parsed = new URL(raw.url.trim());
    } catch {
      throw new McpRegistryError(`Server "${name}" has an invalid URL.`);
    }
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      throw new McpRegistryError(`Server "${name}" must use http or https.`);
    }
    server.url = parsed.toString();
    const headers = normalizeNameMap(raw.headers, `Server "${name}" headers`);
    if (headers) server.headers = headers;
  }
  if (raw.enabled !== undefined) server.enabled = raw.enabled !== false;
  return server;
}

function normalizeServerList(raw) {
  if (!Array.isArray(raw)) throw new McpRegistryError("The server list must be an array.");
  if (raw.length > MAX_SERVERS) throw new McpRegistryError(`At most ${MAX_SERVERS} MCP servers are supported.`);
  const servers = raw.map(normalizeServer);
  const names = new Set();
  for (const server of servers) {
    if (names.has(server.name)) throw new McpRegistryError(`Duplicate MCP server name "${server.name}".`);
    names.add(server.name);
  }
  return servers;
}

/**
 * Splits a config value map into its literal and its secret parts. The
 * secret parts are handed to the resolver; the literals stay as they are.
 */
function partitionConfigValues(values, resolveSecret) {
  const literal = {};
  const secretRefs = [];
  for (const [key, value] of Object.entries(values ?? {})) {
    if (typeof value === "string") {
      literal[key] = value;
      continue;
    }
    secretRefs.push({ key, secretRef: value.secretRef });
  }
  return { literal, secretRefs };
}

async function resolveConfigValues(values, resolveSecret) {
  const { literal, secretRefs } = partitionConfigValues(values, resolveSecret);
  const resolved = { ...literal };
  for (const { key, secretRef } of secretRefs) {
    const value = await resolveSecret(secretRef);
    if (typeof value !== "string" || value.length === 0) {
      throw new McpRegistryError(`The secret "${secretRef}" could not be resolved.`, "secret-missing");
    }
    resolved[key] = value;
  }
  return resolved;
}

function createMcpRegistry({ root, resolveSecret }) {
  const mcpRoot = path.join(root, "mcp");
  const serversFile = path.join(mcpRoot, "servers.json");
  const cacheRoot = path.join(mcpRoot, "cache");

  async function readServers() {
    const raw = await readJsonFile(serversFile);
    if (raw === undefined) return [];
    const list = Array.isArray(raw) ? raw : raw?.servers;
    if (!Array.isArray(list)) return [];
    try {
      return normalizeServerList(list);
    } catch {
      // A hand-edited file that no longer validates must not take the whole
      // agent down; the broken entries are dropped, the rest still work.
      const kept = [];
      for (const entry of list) {
        try {
          kept.push(normalizeServer(entry));
        } catch {
          // Skip the invalid registration.
        }
      }
      return kept;
    }
  }

  async function writeServers(list) {
    const servers = normalizeServerList(list);
    await enqueueForDirectory(mcpRoot, async () => {
      await writeJsonAtomic(serversFile, { v: 1, servers });
    });
    return servers;
  }

  function cacheFile(serverName) {
    return path.join(cacheRoot, serverName, "tools.json");
  }

  /** The last successful tool list, or null when nothing was cached. */
  async function readToolCache(serverName) {
    if (!SERVER_NAME_PATTERN.test(serverName)) return null;
    const raw = await readJsonFile(cacheFile(serverName));
    if (!isPlainObject(raw)) return null;
    const tools = Array.isArray(raw.tools) ? raw.tools : [];
    return {
      fetchedAt: typeof raw.fetchedAt === "number" ? raw.fetchedAt : 0,
      tools: tools.slice(0, MAX_TOOLS_PER_SERVER),
    };
  }

  async function writeToolCache(serverName, payload) {
    if (!SERVER_NAME_PATTERN.test(serverName)) {
      throw new McpRegistryError("The server name is invalid.");
    }
    const tools = Array.isArray(payload?.tools) ? payload.tools : [];
    if (tools.length > MAX_TOOLS_PER_SERVER) {
      throw new McpRegistryError(`A server may expose at most ${MAX_TOOLS_PER_SERVER} tools.`);
    }
    const body = JSON.stringify({ fetchedAt: Date.now(), tools });
    if (body.length > MAX_CACHE_BYTES) {
      throw new McpRegistryError("The tool list is too large to cache.");
    }
    await enqueueForDirectory(cacheRoot, async () => {
      await writeJsonAtomic(cacheFile(serverName), { fetchedAt: Date.now(), tools });
    });
  }

  async function findServer(name) {
    const servers = await readServers();
    return servers.find(server => server.name === name);
  }

  /**
   * The spawn/request-time view of a server: its literals plus the resolved
   * secrets. The plaintext never leaves the main process.
   */
  async function resolveServer(name) {
    const server = await findServer(name);
    if (!server) throw new McpRegistryError(`Unknown MCP server "${name}".`, "not-found");
    const resolved = { ...server };
    if (server.transport === "stdio") {
      resolved.env = await resolveConfigValues(server.env, resolveSecret);
    } else {
      resolved.headers = await resolveConfigValues(server.headers, resolveSecret);
    }
    return resolved;
  }

  return {
    root: mcpRoot,
    serversFile,
    cacheRoot,
    readServers,
    writeServers,
    readToolCache,
    writeToolCache,
    findServer,
    resolveServer,
  };
}

module.exports = {
  McpRegistryError,
  createMcpRegistry,
  normalizeServer,
  normalizeServerList,
  MAX_SERVERS,
  MAX_TOOLS_PER_SERVER,
  SERVER_NAME_PATTERN,
};
