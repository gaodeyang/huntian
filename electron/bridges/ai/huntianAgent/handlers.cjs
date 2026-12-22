"use strict";

/**
 * IPC surface for the HuntianAgent session + audit stores. Window identity is
 * the sender's webContents id — a window can only ever claim or heartbeat as
 * itself, so ownership cannot be spoofed across windows.
 */

const path = require("node:path");

const { createSessionStore } = require("./sessionStore.cjs");
const { createAuditLog } = require("./auditLog.cjs");
const { createSettingsStore } = require("./settings.cjs");
const { createAgentDefinitionStore } = require("./agentDefs.cjs");
const { createMcpRegistry } = require("./mcpRegistry.cjs");
const { createMcpSecretStore } = require("./mcpSecrets.cjs");
const { createMcpStdioHost } = require("./mcpStdio.cjs");
const { performMcpHttpRequest } = require("./mcpHttp.cjs");
const { createMemoryStore } = require("./memoryStore.cjs");
const { createManifestStore } = require("./manifest.cjs");
const { skillsImportMigration } = require("./migrations/skillsImport.cjs");
const { createInstructionsStore } = require("./instructions.cjs");
const { createSkillsProposedStore } = require("./skillsProposed.cjs");
const { createExportBundle } = require("./exportBundle.cjs");
const { createDiagnosticsLog } = require("./logs.cjs");
const { createPolicyRulesStore } = require("./policyRules.cjs");

let defaultStores = null;

function resolveHuntianAgentRoot() {
  const { app } = require("electron");
  return path.join(app.getPath("userData"), "HuntianAgent");
}

/** Every capability id in the catalog — the source of truth for a definition's tool list. */
function knownCapabilityIds() {
  try {
    const { ALL_CAPABILITIES } = require("../../capabilities/catalog/index.cjs");
    return new Set(ALL_CAPABILITIES.map(capability => capability.id));
  } catch {
    return new Set();
  }
}

/**
 * Builds the whole HuntianAgent store graph for one data-home root. Shared
 * by the lazily-created default stores and the handler tests, so the wiring
 * (settings feed, audit feed, migration kick-off) exists exactly once.
 */
function createHuntianAgentStores({
  root,
  safeStorage = null,
  MessageChannelMain = undefined,
  clock = Date.now,
  knownCapabilities = undefined,
} = {}) {
  const sessionStore = createSessionStore({ root });
  const auditLog = createAuditLog({ root });
  const settingsStore = createSettingsStore({ root });
  const diagnosticsLog = createDiagnosticsLog({ root, clock });
  const memoryStore = createMemoryStore({ root, getSettings: () => settingsStore.read(), clock });
  const instructionsStore = createInstructionsStore({ root, getSettings: () => settingsStore.read() });
  const skillsProposed = createSkillsProposedStore({ root, clock });
  const exportBundle = createExportBundle({ root, memoryStore, auditLog, clock });
  const policyRules = createPolicyRulesStore({ root, auditLog, clock });
  const mcpSecrets = createMcpSecretStore({ root, safeStorage });
  const mcpRegistry = createMcpRegistry({
    root,
    resolveSecret: (secretRef) => mcpSecrets.get(secretRef),
  });
  const mcpStdioHost = createMcpStdioHost({ MessageChannelMain });

  // Migrations run once per launch, manifest-keyed. Fire-and-forget with a
  // tracked promise: skills channels await it, everything else is unaffected
  // (the skills-import migration only touches skills/).
  const manifestStore = createManifestStore({
    root,
    clock,
    migrations: [skillsImportMigration],
  });
  const migrationsReady = manifestStore.runMigrations().then((result) => {
    const failed = result.results.filter((entry) => entry.status === "failed");
    if (failed.length > 0) {
      void diagnosticsLog.warn("migrations", "migration sequence stopped", { failed });
    }
    return result;
  }, (error) => {
    void diagnosticsLog.error("migrations", "migration runner threw", { error: String(error?.message ?? error) });
    return null;
  });

  return {
    root,
    sessionStore,
    auditLog,
    settingsStore,
    diagnosticsLog,
    memoryStore,
    instructionsStore,
    skillsProposed,
    exportBundle,
    policyRules,
    manifestStore,
    migrationsReady,
    agentDefs: createAgentDefinitionStore({
      root,
      knownCapabilityIds: knownCapabilities ?? knownCapabilityIds(),
    }),
    mcpRegistry,
    mcpSecrets,
    mcpStdioHost,
  };
}

function getDefaultStores() {
  if (!defaultStores) {
    const root = resolveHuntianAgentRoot();
    let electron = null;
    try {
      electron = require("electron");
    } catch {
      electron = null;
    }
    defaultStores = createHuntianAgentStores({
      root,
      safeStorage: electron?.safeStorage ?? null,
      MessageChannelMain: electron?.MessageChannelMain,
    });
  }
  return defaultStores;
}

function registerHuntianAgentHandlers({ ipcMain, validateSender, stores }) {
  const get = () => stores ?? getDefaultStores();
  const senderWindowId = (event) => event.sender?.id;

  const handle = (channel, run) => {
    ipcMain.handle(channel, async (event, payload) => {
      if (!validateSender(event)) return { ok: false, error: "Unauthorized" };
      try {
        return await run(event, payload ?? {});
      } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
      }
    });
  };

  // --- sessions: plan ---------------------------------------------------------
  handle("huntian:agent:session:plan:get", async (event, { chatSessionId }) => {
    const record = await get().sessionStore.readPlan(chatSessionId);
    return { ok: true, record: record ?? null, callerWindowId: senderWindowId(event) };
  });
  handle("huntian:agent:session:plan:set", async (event, { chatSessionId, record }) => {
    const next = await get().sessionStore.writePlan(chatSessionId, record, senderWindowId(event));
    return { ok: true, record: next };
  });
  handle("huntian:agent:session:plan:claim", async (event, { chatSessionId }) => {
    const result = await get().sessionStore.claimPlan(chatSessionId, senderWindowId(event));
    return { ...result, callerWindowId: senderWindowId(event) };
  });
  handle("huntian:agent:session:plan:heartbeat", async (event, { chatSessionId }) => {
    return get().sessionStore.heartbeatPlan(chatSessionId, senderWindowId(event));
  });
  handle("huntian:agent:session:plan:release", async (event, { chatSessionId }) => {
    return get().sessionStore.releasePlan(chatSessionId, senderWindowId(event));
  });
  handle("huntian:agent:session:plan:list", async () => {
    return { ok: true, entries: await get().sessionStore.listPlans() };
  });

  // --- sessions: deferred questions / todo / GC --------------------------------
  handle("huntian:agent:session:deferred:get", async (_event, { chatSessionId }) => {
    return { ok: true, questions: (await get().sessionStore.readDeferred(chatSessionId)) ?? null };
  });
  handle("huntian:agent:session:deferred:set", async (_event, { chatSessionId, questions }) => {
    await get().sessionStore.writeDeferred(chatSessionId, questions);
    return { ok: true };
  });
  handle("huntian:agent:session:todo:get", async (_event, { chatSessionId }) => {
    return { ok: true, todo: (await get().sessionStore.readTodo(chatSessionId)) ?? null };
  });
  handle("huntian:agent:session:todo:set", async (_event, { chatSessionId, todo }) => {
    await get().sessionStore.writeTodo(chatSessionId, todo);
    return { ok: true };
  });
  handle("huntian:agent:session:delete", async (_event, { chatSessionId }) => {
    return get().sessionStore.deleteSession(chatSessionId);
  });

  // --- settings -----------------------------------------------------------------
  handle("huntian:agent:settings:get", async () => {
    return { ok: true, settings: await get().settingsStore.read() };
  });
  handle("huntian:agent:settings:set", async (_event, { patch }) => {
    return { ok: true, settings: await get().settingsStore.write(patch) };
  });

  // --- subagent role definitions -------------------------------------------------
  handle("huntian:agent:agent-defs:list", async () => {
    return { ok: true, definitions: await get().agentDefs.listDefinitions() };
  });
  handle("huntian:agent:agent-defs:get", async (_event, { name }) => {
    const definition = await get().agentDefs.readDefinition(name);
    return { ok: true, definition: definition ?? null };
  });

  // --- audit --------------------------------------------------------------------
  handle("huntian:agent:audit:append", async (_event, { chatSessionId, records }) => {
    return get().auditLog.append(chatSessionId, records);
  });
  handle("huntian:agent:audit:read", async (_event, { chatSessionId }) => {
    return { ok: true, records: await get().auditLog.read(chatSessionId) };
  });
  handle("huntian:agent:audit:export", async (_event, { chatSessionId }) => {
    return get().auditLog.exportTo(chatSessionId);
  });
  handle("huntian:agent:audit:prune", async () => {
    return get().auditLog.pruneOldAudits();
  });

  // --- long-term memory (huntianAgent.md §memory) --------------------------------
  handle("huntian:agent:memory:propose", async (_event, { input }) => {
    return { ok: true, result: await get().memoryStore.propose(input ?? {}) };
  });
  handle("huntian:agent:memory:update", async (_event, { input }) => {
    return { ok: true, result: await get().memoryStore.update(input ?? {}) };
  });
  handle("huntian:agent:memory:recall", async (_event, { query }) => {
    return { ok: true, ...(await get().memoryStore.recall(query ?? {})) };
  });
  handle("huntian:agent:memory:injection", async (_event, { query }) => {
    return { ok: true, injection: await get().memoryStore.readInjection(query ?? {}) };
  });
  handle("huntian:agent:memory:list", async (_event, { target }) => {
    return { ok: true, partitions: await get().memoryStore.list(target) };
  });
  handle("huntian:agent:memory:remove", async (_event, { id, target }) => {
    return { ok: true, result: await get().memoryStore.remove({ id, target, actor: "user" }) };
  });
  handle("huntian:agent:memory:clear", async (_event, { target }) => {
    return { ok: true, result: await get().memoryStore.clearPartition(target) };
  });
  handle("huntian:agent:memory:bind-host", async (_event, { binding }) => {
    return { ok: true, result: await get().memoryStore.bindHost(binding ?? {}) };
  });
  // Scope derivation lives in the main process so the scopeKey grammar
  // (scopeKey.cjs) has exactly one implementation. The renderer supplies the
  // trusted IP it probed (P10d) plus host identity; trust decisions were
  // already made upstream by ipProbe/sessionOps. The environment (the
  // machine's top-level group) comes from the renderer too: the main process
  // does not know the group tree, and it is what keeps what one environment
  // learns out of another.
  handle("huntian:agent:memory:resolve-scope", async (_event, { serverIp, hostId, hostname, source, environment }) => {
    const { deriveScope } = require("./scopeKey.cjs");
    const derived = deriveScope({ serverIp, hostId });
    const fromIp = derived.kind === "ip4" || derived.kind === "ip6";
    const scope = {
      ...derived,
      ...(fromIp ? { serverIp: derived.canonical } : {}),
      ...(hostname ? { hostname } : {}),
      ...(environment !== undefined && environment !== null ? { environment } : {}),
      source: fromIp ? (source === "socket-direct" ? "socket-direct" : "ssh-connection") : "host-fallback",
      resolvedAt: Date.now(),
    };
    return { ok: true, scope };
  });
  handle("huntian:agent:memory:prune", async () => {
    return { ok: true, result: await get().memoryStore.prune() };
  });

  // --- INSTRUCTIONS.md (human-owned; the agent never writes it) -------------------
  handle("huntian:agent:instructions:get", async () => {
    return { ok: true, text: await get().instructionsStore.read() };
  });
  handle("huntian:agent:instructions:set", async (_event, { text }) => {
    await get().instructionsStore.write(text ?? "");
    return { ok: true, text: await get().instructionsStore.read() };
  });
  handle("huntian:agent:instructions:injection", async (_event, { budget }) => {
    return { ok: true, text: await get().instructionsStore.buildInjection(budget === undefined ? {} : { budget }) };
  });

  // --- skills/_proposed (agent proposes, human publishes) --------------------------
  // Publishing depends on the skills-import migration having run (an imported
  // slug must not be clobbered by a proposal published mid-migration).
  const afterMigrations = async () => {
    const stores = get();
    if (stores.migrationsReady) await stores.migrationsReady;
    return stores;
  };
  handle("huntian:agent:skills:proposed:list", async () => {
    const stores = await afterMigrations();
    return { ok: true, proposals: await stores.skillsProposed.list() };
  });
  handle("huntian:agent:skills:proposed:propose", async (_event, { slug, content, name, description }) => {
    const stores = await afterMigrations();
    return { ok: true, result: await stores.skillsProposed.propose({ slug, content, name, description }) };
  });
  handle("huntian:agent:skills:proposed:publish", async (_event, { slug }) => {
    const stores = await afterMigrations();
    return { ok: true, result: await stores.skillsProposed.publish(slug) };
  });
  handle("huntian:agent:skills:proposed:dismiss", async (_event, { slug }) => {
    const stores = await afterMigrations();
    return { ok: true, result: await stores.skillsProposed.dismiss(slug) };
  });
  handle("huntian:agent:skills:proposed:prune", async () => {
    const stores = await afterMigrations();
    return { ok: true, pruned: await stores.skillsProposed.pruneExpired() };
  });

  // --- policy/rules.json (operator-owned; the agent never writes it) -----------------
  handle("huntian:agent:policy:load", async () => {
    const { rules, removedBuiltins } = await get().policyRules.load();
    return { ok: true, rules, removedBuiltins };
  });
  handle("huntian:agent:policy:save", async (_event, { rules, removedBuiltins }) => {
    const saved = await get().policyRules.save(rules ?? [], { removedBuiltins });
    return { ok: true, ...saved };
  });
  handle("huntian:agent:policy:delete-builtin", async (_event, { ruleId, confirmed, reason }) => {
    return { ok: true, result: await get().policyRules.deleteBuiltin({ ruleId, confirmed, reason }) };
  });

  // --- exports -----------------------------------------------------------------------
  handle("huntian:agent:export:memory", async (_event, { chatSessionId, target }) => {
    return await get().exportBundle.exportMemory({ chatSessionId, target });
  });

  // --- MCP servers (spec.md §8.1) -----------------------------------------------
  handle("huntian:agent:mcp:servers:list", async () => {
    return { ok: true, servers: await get().mcpRegistry.readServers() };
  });
  handle("huntian:agent:mcp:servers:set", async (_event, { servers }) => {
    const written = await get().mcpRegistry.writeServers(servers ?? []);
    return { ok: true, servers: written };
  });
  handle("huntian:agent:mcp:cache:read", async (_event, { serverName }) => {
    return { ok: true, cache: await get().mcpRegistry.readToolCache(serverName) };
  });
  handle("huntian:agent:mcp:cache:write", async (_event, { serverName, tools }) => {
    await get().mcpRegistry.writeToolCache(serverName, { tools });
    return { ok: true };
  });

  // The stdio server is spawned here; the JSON-RPC protocol runs in the
  // renderer over the message port that comes with the open call.
  handle("huntian:agent:mcp:stdio:open", async (event, { serverName }) => {
    const server = await get().mcpRegistry.resolveServer(serverName);
    if (server.transport !== "stdio") {
      return { ok: false, error: `MCP server "${serverName}" is not a stdio server.` };
    }
    const opened = get().mcpStdioHost.open({
      serverName: server.name,
      command: server.command,
      args: server.args,
      env: server.env,
      webContents: event.sender,
    });
    return { ok: true, ...opened };
  });
  handle("huntian:agent:mcp:stdio:close", async (_event, { handle }) => {
    return { ok: get().mcpStdioHost.close(handle) };
  });

  // The HTTP request is made here so a `secretRef` header is resolved in the
  // main process and never reaches the renderer.
  handle("huntian:agent:mcp:http:request", async (_event, { serverName, url, method, headers, body }) => {
    const server = await get().mcpRegistry.resolveServer(serverName);
    if (server.transport !== "http") {
      return { ok: false, error: `MCP server "${serverName}" is not an HTTP server.` };
    }
    // The renderer may only talk to the endpoint the user registered.
    if (typeof url !== "string" || url !== server.url) {
      return { ok: false, error: "The MCP request URL does not match the registered endpoint." };
    }
    const response = await performMcpHttpRequest({
      url: server.url,
      method: method === "GET" || method === "DELETE" ? method : "POST",
      headers: { ...(server.headers ?? {}), ...(headers ?? {}) },
      body,
      resolveAgent: async (target) => {
        try {
          const { resolveOutboundHttpAgent } = require("../../httpNetworkProxyAgent.cjs");
          const { session } = require("electron");
          return await resolveOutboundHttpAgent(target, { session: session?.defaultSession });
        } catch {
          return undefined;
        }
      },
    });
    return { ok: true, ...response };
  });

  // --- MCP credentials ------------------------------------------------------------
  handle("huntian:agent:mcp:secret:put", async (_event, { value }) => {
    const { secretRef } = await get().mcpSecrets.put(value);
    return { ok: true, secretRef };
  });
  handle("huntian:agent:mcp:secret:delete", async (_event, { secretRef }) => {
    return { ok: await get().mcpSecrets.remove(secretRef) };
  });
}

module.exports = {
  registerHuntianAgentHandlers,
  createHuntianAgentStores,
  resolveHuntianAgentRoot,
  _resetDefaultStoresForTests: () => { defaultStores = null; },
};
