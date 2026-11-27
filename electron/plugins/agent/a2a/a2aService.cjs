"use strict";

/**
 * The A2A agent service (docs/huntian/spec.md §8.3).
 *
 * A2A exposes the semantics already present in `PluginAgentService`
 * (agent.send / agent.read / agent.history / agent.stop / agent.closeChat and
 * the backend/target/chat discovery routes) to an external peer over the
 * stdio JSON-RPC transport. It is a transport adapter, not a second state
 * machine: the turn lifecycle, budgets, conversation store and trusted host
 * adapter are the real ones, reused as-is.
 *
 * The reuse mechanism is a second `PluginAgentService` instantiation whose
 * "plugin" identity is synthetic and minted per peer connection. Each peer
 * gets a private pluginId/runtimeId/source, so `PluginAISourceBinding` and the
 * delegated scopes isolate peers from each other exactly like two different
 * plugins. The synthetic manifest never declares `ai.agent.actions` and the
 * synthetic database answers `deny` for it, so delegated tool capabilities are
 * always empty: an A2A peer can hold a conversation with the in-app agent but
 * can never execute a delegated Agent tool. Anything stronger would exceed the
 * trust budget of the external-MCP token that authenticates the peer.
 *
 * Direct method calls bypass the RPC registry, whose `authorization` wrapper
 * normally enforces the `ai.agent.use` permission gate. The A2A layer replaces
 * that gate with its own: the caller (mcpServerBridge) only routes here from a
 * socket authenticated with the external-MCP token while the external toggle
 * is enabled. Params and results are validated here with the same contract
 * definitions the registry route uses, so the wire surface is identical.
 */

const { randomUUID } = require("node:crypto");
const { PluginAgentService, PLUGIN_AGENT_ROUTES } = require("../agentService.cjs");
const { PluginAgentConversationStore } = require("../conversationStore.cjs");
const { PluginPermissionEngine } = require("../../permissionEngine.cjs");
const { createDefinitionValidator } = require("../../contractValidator.cjs");
const { PluginRpcError, RPC_ERRORS } = require("../../rpcRouter.cjs");

const fail = (code, message) => new PluginRpcError(RPC_ERRORS[code], message ?? "A2A agent operation unavailable");

// The synthetic peer contract version. It only has to be stable for the
// lifetime of one connection because the source binding pins it per peer.
const PEER_VERSION = "1.0.0";
const MAX_PEERS = 64;

// route table keyed by wire method name, with lazily created validators
const ROUTE_BY_METHOD = new Map();
for (const [operation, paramsType, resultType] of PLUGIN_AGENT_ROUTES) {
  ROUTE_BY_METHOD.set(`agent.${operation}`, { operation, paramsType, resultType, input: null, output: null });
}

function createPeerDatabase() {
  // pluginId -> { pluginId, runtimeId, privateOwner, manifest, source }
  const peers = new Map();
  const owners = new Map();
  return {
    peers,
    register({ pluginId, runtimeId, manifest, source }) {
      const privateOwner = `a2a-owner:${pluginId}`;
      const record = Object.freeze({ pluginId, runtimeId, privateOwner, manifest, source });
      peers.set(pluginId, record);
      owners.set(privateOwner, pluginId);
      return record;
    },
    unregister(pluginId) {
      const record = peers.get(pluginId);
      if (record) owners.delete(record.privateOwner);
      peers.delete(pluginId);
    },
    getActivePlugin(pluginId) {
      const record = peers.get(pluginId);
      if (!record) return null;
      return {
        id: record.pluginId,
        enabled: true,
        activeVersion: PEER_VERSION,
        manifest: record.manifest,
        source: record.source,
        runtime: { status: "running" },
      };
    },
    getRetainedPluginSource(pluginId) {
      return peers.get(pluginId)?.source ?? null;
    },
    privateOwner(pluginId) {
      return peers.get(pluginId)?.privateOwner ?? null;
    },
    publicPluginId(privateOwner) {
      return owners.get(privateOwner) ?? null;
    },
    // Delegated Agent tool capabilities are never granted to a peer: the
    // engine answers deny for the actions permission, mirroring a manifest
    // that does not declare it.
    getPermissionMode: (_pluginId, permission) => (permission === "ai.agent.actions" ? "deny" : "allow"),
    listPermissionGrants: () => [],
    recordSecurityAudit: () => {},
  };
}

function createA2AAgentService(options) {
  const database = createPeerDatabase();
  const permissionEngine = new PluginPermissionEngine({ database, clock: options.clock });
  const agentService = new PluginAgentService({
    database,
    permissionEngine,
    getRuntimeIdentity: (pluginId) => {
      const record = database.peers.get(pluginId);
      if (!record) return null;
      return { pluginId: record.pluginId, pluginVersion: PEER_VERSION, runtimeId: record.runtimeId, runtimeKind: "browser" };
    },
    hostAdapter: options.hostAdapter,
    conversationStore: new PluginAgentConversationStore(options.conversationDirectory),
    getMcpBridge: options.getMcpBridge,
    getTargetManager: options.getTargetManager,
    getSessionBinding: options.getSessionBinding,
    clock: options.clock,
  });

  // peerId -> { pluginId, runtimeId }
  const attached = new Map();
  let closed = false;

  function attachPeer() {
    if (closed) throw fail("unavailable", "A2A agent transport is closed");
    if (attached.size >= MAX_PEERS) throw fail("resourceExhausted", "A2A peer limit reached");
    const peerId = randomUUID();
    const pluginId = `huntian.a2a.peer.${peerId}`;
    const runtimeId = `a2a:${peerId}`;
    // A manifest without ai.agent.actions: openChat computes capabilities=[]
    // even before the permission-mode deny is consulted.
    const manifest = Object.freeze({ id: pluginId, publisher: "huntian", version: PEER_VERSION, permissions: { required: [] } });
    const source = Object.freeze({ id: `a2a:${peerId}`, kind: "a2a-peer", origin: null });
    database.register({ pluginId, runtimeId, manifest, source });
    attached.set(peerId, { pluginId, runtimeId });

    const peer = {
      peerId,
      pluginId,
      runtimeId,
      async handleCall(method, params, signal) {
        if (closed || !attached.has(peerId)) throw fail("unavailable", "A2A peer was released");
        const route = ROUTE_BY_METHOD.get(method);
        if (!route) throw fail("methodNotFound", `Unknown A2A method: ${String(method)}`);
        route.input ??= createDefinitionValidator(route.paramsType);
        route.output ??= createDefinitionValidator(route.resultType);
        if (!route.input(params ?? {})) throw fail("invalidArgument", "Invalid A2A request params");
        const context = {
          pluginId,
          pluginVersion: PEER_VERSION,
          runtimeId,
          runtimeKind: "browser",
          manifest,
          signal,
          // The registry mints one permission operation object per request;
          // `send` keys its startup-turn bookkeeping by object identity.
          permissionOperation: Object.freeze({}),
          assertActive: async () => {
            if (closed) throw fail("unavailable", "A2A agent transport is closed");
            if (!attached.has(peerId)) throw fail("cancelled", "A2A peer was released");
            signal?.throwIfAborted();
          },
        };
        const result = await agentService[route.operation](Object.freeze(structuredClone(params ?? {})), context);
        if (route.operation === "send") {
          // Mirror the registry's post-response handoff: mark the turn as
          // delivered and detach the startup abort listener so a later cancel
          // of the *send request* cannot kill a turn the peer already owns.
          const turn = agentService.startupTurns.get(context.permissionOperation);
          if (!turn || turn.handle !== result.turnHandle) throw fail("cancelled");
          turn.handoffReady = true;
          turn.detachStartup();
        }
        if (!route.output(result)) throw fail("internal", "Invalid A2A result");
        return result;
      },
    };
    return peer;
  }

  function detachPeer(peerId) {
    const record = attached.get(peerId);
    if (!record) return false;
    attached.delete(peerId);
    agentService.releaseRuntime(record.runtimeId);
    database.unregister(record.pluginId);
    return true;
  }

  function shutdown() {
    closed = true;
    for (const record of attached.values()) {
      try { agentService.releaseRuntime(record.runtimeId); } catch {}
    }
    attached.clear();
    agentService.shutdown();
    permissionEngine.shutdown();
  }

  return { attachPeer, detachPeer, shutdown, agentService };
}

module.exports = { createA2AAgentService, A2A_PEER_VERSION: PEER_VERSION };
