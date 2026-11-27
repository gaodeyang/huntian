#!/usr/bin/env node
"use strict";

/**
 * The A2A stdio server (docs/huntian/spec.md §8.3, §9).
 *
 * An external agent peer spawns this process and speaks newline-delimited
 * JSON-RPC over stdin/stdout:
 *
 *   -> {"id":1,"method":"agent.listBackends","params":{}}
 *   <- {"id":1,"result":{"items":[...]}}
 *   -> {"id":2,"method":"agent.send","params":{"chatHandle":"...","text":"..."}}
 *   -> {"method":"$/cancelRequest","params":{"requestId":2}}   (notification)
 *
 * The exposed surface is exactly the semantics already present in
 * `electron/plugins/agent/agentService.cjs`: agent.listBackends,
 * agent.selectTargets, agent.listChats, agent.openChat, agent.send,
 * agent.read, agent.history, agent.stop, agent.closeChat. Same turn lifecycle
 * as the in-app agent — this file is a transport adapter, not a second state
 * machine.
 *
 * Like `electron/mcp/huntian-external-mcp-server.cjs`, the process reads the
 * external-MCP discovery file written by the running app, connects to the
 * loopback TCP bridge, authenticates with the external token, and forwards
 * calls. stdio-first by design: no listening socket, no new network surface
 * (spec risk table; a remote transport needs its own auth design).
 *
 * Usage:  node electron/plugins/agent/a2a/stdioA2AServer.cjs
 */

const net = require("node:net");
const fs = require("node:fs");

const { PluginRpcError, RPC_ERRORS } = require("../../rpcRouter.cjs");
const { PLUGIN_AGENT_ROUTES } = require("../agentService.cjs");

const CANCEL_METHOD = "$/cancelRequest";
const PARSE_ERROR = -32700;
const INVALID_REQUEST = -32600;
const METHOD_NOT_FOUND = -32601;
const INTERNAL_ERROR = -32603;
const REQUEST_CANCELLED = -32800;
const MAX_INFLIGHT_REQUESTS = 64;
const MAX_BUFFER_BYTES = 10 * 1024 * 1024;

// The exact agent.* wire surface, derived from the service's own route table
// so this transport can never drift from PluginAgentService.
const A2A_METHODS = Object.freeze(new Set(PLUGIN_AGENT_ROUTES.map(([operation]) => `agent.${operation}`)));

function isA2AMethod(method) {
  return typeof method === "string" && A2A_METHODS.has(method);
}

/**
 * The pure stdio JSON-RPC transport: framing, request/notification split,
 * cancellation, and error mapping. `call(method, params, { signal })` is
 * injected so the transport is testable without a socket or Electron.
 */
function createStdioJsonRpcServer({ input, output, call, log = () => {} }) {
  let buffer = "";
  let closed = false;
  // request id (raw JSON value) -> AbortController
  const inflight = new Map();
  let settleResolvers = [];

  const write = (message) => {
    if (closed) return;
    try {
      output.write(`${JSON.stringify(message)}\n`);
    } catch {
      // A dead output stream ends the server via the input side.
    }
  };
  const writeResult = (id, result) => write({ jsonrpc: "2.0", id, result });
  const writeError = (id, code, message, data) => write({
    jsonrpc: "2.0", id, error: { code, message, ...(data !== undefined ? { data } : {}) },
  });

  const checkSettled = () => {
    if (closed && inflight.size === 0) {
      const resolvers = settleResolvers;
      settleResolvers = [];
      for (const resolve of resolvers) resolve();
    }
  };

  const handleLine = async (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      writeError(null, PARSE_ERROR, "Parse error");
      return;
    }
    const { id, method, params } = message ?? {};
    const isNotification = id === undefined || id === null;
    if (typeof method !== "string" || !method) {
      // Notifications with a broken shape are silently dropped, per JSON-RPC.
      if (!isNotification) writeError(id ?? null, INVALID_REQUEST, "Invalid Request");
      return;
    }
    if (isNotification) {
      if (method === CANCEL_METHOD) {
        const requestId = params?.requestId !== undefined ? params.requestId : params?.id;
        try {
          inflight.get(requestId)?.abort();
        } catch {}
      }
      return;
    }
    if (inflight.size >= MAX_INFLIGHT_REQUESTS) {
      writeError(id, RPC_ERRORS.resourceExhausted, "Too many concurrent A2A requests");
      return;
    }
    const controller = new AbortController();
    inflight.set(id, controller);
    try {
      const result = await call(method, params ?? {}, { signal: controller.signal });
      writeResult(id, result);
    } catch (error) {
      if (controller.signal.aborted) {
        writeError(id, REQUEST_CANCELLED, "Request cancelled");
      } else if (typeof error?.code === "number") {
        writeError(id, error.code, error?.message || "Agent request failed", error?.data);
      } else {
        log(`agent call failed: ${error?.message || error}`);
        writeError(id, INTERNAL_ERROR, error?.message || "Internal error");
      }
    } finally {
      inflight.delete(id);
      checkSettled();
    }
  };

  const onData = (chunk) => {
    const text = typeof chunk === "string" ? chunk : chunk.toString("utf8");
    if (buffer.length + text.length > MAX_BUFFER_BYTES) {
      log("input buffer exceeded, shutting down");
      close();
      return;
    }
    buffer += text;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      if (line.trim()) void handleLine(line);
    }
  };
  const onEnd = () => close();

  input.on("data", onData);
  input.on("end", onEnd);
  input.on("error", () => close());

  function close() {
    if (closed) return;
    closed = true;
    input.removeListener("data", onData);
    input.removeListener("end", onEnd);
    for (const controller of inflight.values()) {
      try { controller.abort(); } catch {}
    }
    try { output.end?.(); } catch {}
    checkSettled();
  }

  return {
    close,
    get closed() { return closed; },
    pending: () => inflight.size,
    /** Resolves once the transport is closed and every in-flight call settled. */
    settle: () => (closed && inflight.size === 0 ? Promise.resolve() : new Promise((resolve) => settleResolvers.push(resolve))),
  };
}

/**
 * The TCP leg: connects to the app's loopback MCP bridge, authenticates with
 * the external-MCP token, and forwards agent.* calls as newline-delimited
 * JSON-RPC. Reconnects lazily (single-flight) like huntian-mcp-server.cjs.
 */
function connectA2ABridge({ host = "127.0.0.1", port, token, connect = net.createConnection, log = () => {} }) {
  let socket = null;
  let ready = null; // single-flight connect+auth promise
  let buffer = "";
  let nextId = 1;
  const pending = new Map(); // numeric bridge id -> { resolve, reject }
  let closed = false;

  const failPending = (error) => {
    for (const entry of pending.values()) entry.reject(error);
    pending.clear();
  };

  const sendLine = (message) => {
    socket.write(`${JSON.stringify(message)}\n`);
  };

  const onSocketData = (chunk) => {
    buffer += chunk;
    let newlineIdx;
    while ((newlineIdx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, newlineIdx);
      buffer = buffer.slice(newlineIdx + 1);
      if (!line.trim()) continue;
      let message;
      try { message = JSON.parse(line); } catch { continue; }
      const entry = pending.get(message.id);
      if (!entry) continue;
      pending.delete(message.id);
      if (message.error) entry.reject(new PluginRpcError(
        typeof message.error.code === "number" ? message.error.code : RPC_ERRORS.internal,
        message.error.message || "Bridge request failed",
      ));
      else entry.resolve(message.result);
    }
  };

  const onSocketDown = (error) => {
    if (socket) {
      socket.removeListener("data", onSocketData);
      socket.removeListener("close", onSocketDown);
      socket.removeListener("error", onSocketDown);
    }
    socket = null;
    ready = null;
    buffer = "";
    failPending(new PluginRpcError(RPC_ERRORS.unavailable, error?.message || "A2A bridge connection lost"));
  };

  const rpc = (method, params, id) => new Promise((resolve, reject) => {
    pending.set(id, { resolve, reject });
    try {
      sendLine({ jsonrpc: "2.0", id, method, params });
    } catch (error) {
      pending.delete(id);
      reject(new PluginRpcError(RPC_ERRORS.unavailable, error?.message || "A2A bridge write failed"));
    }
  });

  const ensureConnected = () => {
    if (closed) return Promise.reject(new PluginRpcError(RPC_ERRORS.unavailable, "A2A bridge client is closed"));
    if (ready) return ready;
    ready = new Promise((resolve, reject) => {
      const next = connect({ host, port });
      next.setEncoding("utf-8");
      let settled = false;
      const fail = (error) => {
        if (settled) return;
        settled = true;
        next.destroy();
        reject(new PluginRpcError(RPC_ERRORS.unavailable, error?.message || "A2A bridge connection failed"));
      };
      next.once("error", fail);
      next.once("connect", () => {
        socket = next;
        buffer = "";
        next.on("data", onSocketData);
        next.once("close", onSocketDown);
        next.once("error", onSocketDown);
        const authId = nextId++;
        rpc("auth/verify", { token }, authId).then((result) => {
          if (settled) return;
          settled = true;
          next.removeListener("error", fail);
          if (result?.ok !== true) {
            onSocketDown(new Error("A2A bridge authentication failed"));
            reject(new PluginRpcError(RPC_ERRORS.unauthenticated, "A2A bridge authentication failed"));
            return;
          }
          resolve();
        }, (error) => {
          if (settled) return;
          settled = true;
          onSocketDown(error);
          // Any handshake failure is an authentication failure to the peer.
          reject(new PluginRpcError(RPC_ERRORS.unauthenticated, error?.message || "A2A bridge authentication failed"));
        });
      });
    }).catch((error) => {
      ready = null;
      throw error;
    });
    return ready;
  };

  const call = async (method, params, { signal } = {}) => {
    if (!isA2AMethod(method)) throw new PluginRpcError(RPC_ERRORS.methodNotFound, `Unknown A2A method: ${String(method)}`);
    signal?.throwIfAborted();
    await ensureConnected();
    signal?.throwIfAborted();
    const id = nextId++;
    const request = rpc(method, params, id);
    const onCancel = () => {
      const entry = pending.get(id);
      if (!entry) return;
      // Tell the app to abort the in-flight agent request, then fail locally.
      try { sendLine({ jsonrpc: "2.0", method: CANCEL_METHOD, params: { requestId: id } }); } catch {}
      pending.delete(id);
      entry.reject(new PluginRpcError(RPC_ERRORS.cancelled, "A2A request cancelled"));
    };
    if (signal) {
      if (signal.aborted) { onCancel(); }
      else signal.addEventListener("abort", onCancel, { once: true });
    }
    try {
      return await request;
    } finally {
      signal?.removeEventListener("abort", onCancel);
    }
  };

  const close = () => {
    closed = true;
    failPending(new PluginRpcError(RPC_ERRORS.unavailable, "A2A bridge client is closed"));
    try { socket?.destroy(); } catch {}
    socket = null;
    ready = null;
  };

  return { call, close };
}

function main() {
  const { resolveExistingExternalMcpDiscoveryFilePath } = require("../../../cli/externalMcpDiscoveryPath.cjs");
  const { readExternalDiscovery } = require("../../../cli/externalMcpDiscovery.cjs");

  const log = (message) => process.stderr.write(`[huntian-a2a] ${message}\n`);
  const discoveryPath = resolveExistingExternalMcpDiscoveryFilePath();
  if (!fs.existsSync(discoveryPath)) {
    process.stderr.write(
      `[huntian-a2a] Discovery file not found at ${discoveryPath}. `
      + "Enable External MCP in Huntian Settings → AI and keep the app running.\n",
    );
    process.exit(1);
  }
  let discovery;
  try {
    discovery = readExternalDiscovery(discoveryPath);
  } catch (error) {
    process.stderr.write(`[huntian-a2a] Failed to read discovery: ${error?.message || error}\n`);
    process.exit(1);
  }

  const bridge = connectA2ABridge({ host: discovery.host, port: discovery.port, token: discovery.token, log });
  const server = createStdioJsonRpcServer({
    input: process.stdin,
    output: process.stdout,
    call: (method, params, options) => bridge.call(method, params, options),
    log,
  });
  const exit = () => {
    server.close();
    bridge.close();
    void server.settle().then(() => process.exit(0));
    // Never hang on exit if a call refuses to settle.
    setTimeout(() => process.exit(0), 2_000).unref();
  };
  process.stdin.resume();
  process.once("SIGINT", exit);
  process.once("SIGTERM", exit);
  process.stdin.once("end", () => {
    // Give in-flight responses a moment to flush, then exit.
    bridge.close();
    void server.settle().then(() => process.exit(0));
    setTimeout(() => process.exit(0), 2_000).unref();
  });
  process.on("uncaughtException", (error) => {
    log(`fatal: ${error?.stack || error}`);
    process.exit(1);
  });
}

if (require.main === module) main();

module.exports = { createStdioJsonRpcServer, connectA2ABridge, isA2AMethod, A2A_METHODS, CANCEL_METHOD };
