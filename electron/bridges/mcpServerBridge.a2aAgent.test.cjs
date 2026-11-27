"use strict";

// A2A bridge glue (docs/huntian/spec.md §8.3): agent.* JSON-RPC calls from
// external-token sockets are routed to the plugin host's A2A service, one
// isolated peer per socket, cancellable via $/cancelRequest, and gated by the
// External MCP toggle. Driven over a real loopback TCP server like the other
// mcpServerBridge suites.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const net = require("node:net");
const tempDirBridge = require("./tempDirBridge.cjs");
const bridge = require("./mcpServerBridge.cjs");
const privacy = require("../shared/aiPrivacyService.cjs");
const { PluginRpcError, RPC_ERRORS } = require("../plugins/rpcRouter.cjs");

function setup(t) {
  privacy.configure({ enabled: false });
  const dir = fs.mkdtempSync(`${tempDirBridge.getTempFilePath("a2a-agent")}-`);
  const sockets = [];
  const peers = [];
  const detached = [];
  let handleCallImpl = async (method) => ({ items: [], method });
  const fakeService = {
    attachPeer: () => {
      const peer = {
        peerId: `peer-${peers.length + 1}`,
        handleCall: (method, params, signal) => handleCallImpl(method, params, signal),
      };
      peers.push(peer);
      return peer;
    },
    detachPeer: (peerId) => { detached.push(peerId); return true; },
  };
  let externalEnabled = true;
  const activity = [];
  bridge.init({
    sessions: new Map(),
    cliDiscoveryFilePath: path.join(dir, "discovery.json"),
    terminalWorkerManager: { request: async () => ({ ok: true, stdout: "", stderr: "", exitCode: 0 }) },
  });
  bridge.setExternalMcpHooks({
    isEnabled: () => externalEnabled,
    recordActivity: (entry) => activity.push(entry),
  });
  bridge.setPermissionMode("confirm");
  bridge.setA2AAgentService(() => fakeService);
  t.after(() => {
    for (const socket of sockets) { try { socket.destroy(); } catch {} }
    bridge.disconnectExternalMcpClients();
    bridge.setA2AAgentService(null);
    bridge.setExternalMcpHooks(null);
    bridge.cleanup();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, peers, detached, activity, fakeService,
    handleCall: (fn) => { handleCallImpl = fn; },
    enable: (value) => { externalEnabled = value; },
    sockets };
}

// A raw NDJSON client: the cancel notification has no id, so the tests need
// full control over framing rather than a request/response-only helper.
async function connectRaw(sockets, port, token) {
  const socket = net.createConnection({ port, host: "127.0.0.1" });
  sockets.push(socket);
  await new Promise((resolve, reject) => {
    socket.once("connect", resolve); socket.once("error", reject);
  });
  socket.setEncoding("utf-8");
  const responses = new Map();
  const waiters = [];
  let buffer = "";
  socket.on("data", (chunk) => {
    buffer += chunk;
    let idx;
    while ((idx = buffer.indexOf("\n")) !== -1) {
      const line = buffer.slice(0, idx);
      buffer = buffer.slice(idx + 1);
      if (!line.trim()) continue;
      const message = JSON.parse(line);
      responses.set(message.id, message);
      for (const wake of waiters.splice(0)) wake();
    }
  });
  const send = (message) => socket.write(`${JSON.stringify(message)}\n`);
  const wait = async (id) => {
    while (!responses.has(id)) await new Promise((resolve) => waiters.push(resolve));
    return responses.get(id);
  };
  send({ jsonrpc: "2.0", id: 0, method: "auth/verify", params: { token } });
  const auth = await wait(0);
  assert.equal(auth.result?.ok, true, JSON.stringify(auth));
  return { socket, send, wait };
}

const eventually = async (predicate) => {
  for (let i = 0; i < 200; i += 1) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  throw new Error("condition was never met");
};

test("agent.* from an external socket reaches the A2A service and detaches on disconnect", { timeout: 15_000 }, async (t) => {
  const f = setup(t);
  const seen = [];
  f.handleCall(async (method, params) => { seen.push({ method, params }); return { items: [{ backendRef: "b1" }] }; });
  const token = bridge.issueExternalMcpAuthToken();
  const port = await bridge.getOrCreateHost();
  const client = await connectRaw(f.sockets, port, token);

  client.send({ jsonrpc: "2.0", id: 1, method: "agent.listBackends", params: {} });
  const first = await client.wait(1);
  assert.deepEqual(first.result, { items: [{ backendRef: "b1" }] });
  assert.equal(f.peers.length, 1, "one peer is attached per socket");

  // A second call reuses the same peer identity.
  client.send({ jsonrpc: "2.0", id: 2, method: "agent.listChats", params: {} });
  await client.wait(2);
  assert.equal(f.peers.length, 1);
  assert.deepEqual(seen, [
    { method: "agent.listBackends", params: {} },
    { method: "agent.listChats", params: {} },
  ]);
  assert.ok(f.activity.some((entry) => entry.method === "agent.listBackends"));

  client.socket.destroy();
  await eventually(() => f.detached.length === 1);
  assert.equal(f.detached[0], f.peers[0].peerId);
});

test("$/cancelRequest aborts exactly the named in-flight agent request", { timeout: 15_000 }, async (t) => {
  const f = setup(t);
  const signals = [];
  f.handleCall((method, params, signal) => new Promise((resolve, reject) => {
    signals.push({ method, signal });
    signal.addEventListener("abort", () => reject(new PluginRpcError(RPC_ERRORS.cancelled, "A2A request cancelled")), { once: true });
    if (method === "agent.listBackends") resolve({ items: [] });
  }));
  const token = bridge.issueExternalMcpAuthToken();
  const port = await bridge.getOrCreateHost();
  const client = await connectRaw(f.sockets, port, token);

  client.send({ jsonrpc: "2.0", id: 1, method: "agent.listBackends", params: {} });
  await client.wait(1);
  client.send({ jsonrpc: "2.0", id: 2, method: "agent.read", params: { turnHandle: "t1" } });
  client.send({ jsonrpc: "2.0", id: 3, method: "agent.read", params: { turnHandle: "t2" } });
  await eventually(() => signals.length === 3);
  client.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { requestId: 2 } });

  const cancelled = await client.wait(2);
  assert.equal(cancelled.error.code, RPC_ERRORS.cancelled);
  assert.equal(signals[1].signal.aborted, true);
  assert.equal(signals[2].signal.aborted, false, "the sibling request keeps running");
  // A cancel for an unknown id is a no-op, and notifications never answer.
  client.send({ jsonrpc: "2.0", method: "$/cancelRequest", params: { requestId: 999 } });
  await new Promise((resolve) => setTimeout(resolve, 50));
  assert.equal(signals[2].signal.aborted, false);
});

test("the External MCP toggle gates agent.* on already-authenticated sockets", { timeout: 15_000 }, async (t) => {
  const f = setup(t);
  let calls = 0;
  f.handleCall(async () => { calls += 1; return { items: [] }; });
  const token = bridge.issueExternalMcpAuthToken();
  const port = await bridge.getOrCreateHost();
  const client = await connectRaw(f.sockets, port, token);

  client.send({ jsonrpc: "2.0", id: 1, method: "agent.listBackends", params: {} });
  assert.ok((await client.wait(1)).result);
  f.enable(false);
  client.send({ jsonrpc: "2.0", id: 2, method: "agent.send", params: { chatHandle: "c", text: "hi" } });
  const denied = await client.wait(2);
  assert.equal(denied.error.code, -32001);
  assert.match(denied.error.message, /External MCP is disabled/u);
  assert.equal(calls, 1, "the gated call never reaches the service");
});

test("without an A2A service, agent.* is an unknown method, and non-external sockets never reach it", { timeout: 15_000 }, async (t) => {
  const f = setup(t);
  f.handleCall(async () => { throw new Error("must not be called"); });
  const token = bridge.issueExternalMcpAuthToken();
  const port = await bridge.getOrCreateHost();

  bridge.setA2AAgentService(null);
  const client = await connectRaw(f.sockets, port, token);
  client.send({ jsonrpc: "2.0", id: 1, method: "agent.listBackends", params: {} });
  const missing = await client.wait(1);
  assert.equal(missing.error.code, -32601);
  bridge.setA2AAgentService(() => f.fakeService);

  // A managed (CLI-token) socket is not an A2A peer: agent.* falls through to
  // the ordinary dispatcher, which does not know the method.
  bridge.setA2AAgentService(() => { throw new Error("managed sockets must not attach peers"); });
  const managedToken = bridge.buildMcpServerConfig(port, [], `plugin-agent:${require("node:crypto").randomUUID()}`)
    .env.find((entry) => entry.name === "HUNTIAN_MCP_TOKEN").value;
  const managed = await connectRaw(f.sockets, port, managedToken);
  managed.send({ jsonrpc: "2.0", id: 1, method: "agent.listBackends", params: {} });
  const routed = await managed.wait(1);
  assert.ok(routed.error, JSON.stringify(routed));
  assert.notEqual(routed.error.code, -32601, "managed sockets take the ordinary dispatch path");
  assert.equal(f.peers.length, 0);
  bridge.setA2AAgentService(() => f.fakeService);
});
