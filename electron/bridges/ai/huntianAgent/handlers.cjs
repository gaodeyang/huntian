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

function getDefaultStores() {
  if (!defaultStores) {
    const root = resolveHuntianAgentRoot();
    defaultStores = {
      root,
      sessionStore: createSessionStore({ root }),
      auditLog: createAuditLog({ root }),
      settingsStore: createSettingsStore({ root }),
      agentDefs: createAgentDefinitionStore({ root, knownCapabilityIds: knownCapabilityIds() }),
    };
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
  handle("huntian:agent:session:plan:set", async (_event, { chatSessionId, record }) => {
    const next = await get().sessionStore.writePlan(chatSessionId, record);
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
}

module.exports = {
  registerHuntianAgentHandlers,
  resolveHuntianAgentRoot,
  _resetDefaultStoresForTests: () => { defaultStores = null; },
};
