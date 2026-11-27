"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const { EventEmitter } = require("node:events");
const { PluginRpcError, RPC_ERRORS } = require("../../rpcRouter.cjs");
const { createStdioJsonRpcServer, connectA2ABridge, isA2AMethod } = require("./stdioA2AServer.cjs");
const { PLUGIN_AGENT_ROUTES } = require("../agentService.cjs");

// A minimal stdin/stdout pair: the transport reads from an emitter and
// writes to a collector, so framing is testable without a real process.
function streams() {
  const input = new EventEmitter();
  input.resume = () => {};
  const written = [];
  const output = {
    write: (chunk) => { written.push(chunk); return true; },
    end: () => { output.ended = true; },
    ended: false,
  };
  const responses = () => written.map((chunk) => JSON.parse(chunk.trimEnd()));
  return { input, output, written, responses };
}

const tick = async () => { await new Promise((resolve) => setTimeout(resolve, 0)); };
const settle = async () => { for (let i = 0; i < 8; i += 1) await tick(); };

test("the A2A wire surface is exactly the PluginAgentService route table", () => {
  const expected = PLUGIN_AGENT_ROUTES.map(([operation]) => `agent.${operation}`);
  assert.deepEqual([...expected].sort(), [
    "agent.closeChat", "agent.history", "agent.listBackends", "agent.listChats",
    "agent.openChat", "agent.read", "agent.selectTargets", "agent.send", "agent.stop",
  ]);
  for (const method of expected) assert.equal(isA2AMethod(method), true, method);
  assert.equal(isA2AMethod("agent.destroy"), false);
  assert.equal(isA2AMethod("huntian/exec"), false);
  assert.equal(isA2AMethod(undefined), false);
});

test("requests are framed line by line, even when split across chunks", async () => {
  const { input, output, responses } = streams();
  const seen = [];
  const server = createStdioJsonRpcServer({ input, output, call: async (method, params) => {
    seen.push({ method, params });
    return { ok: method };
  } });
  input.emit("data", '{"id":1,"method":"agent.listBacke');
  input.emit("data", 'nds","params":{}}\n{"id":2,"method":"agent.read","params":{"turnHandle":"t"}}\n');
  await settle();
  assert.deepEqual(seen, [
    { method: "agent.listBackends", params: {} },
    { method: "agent.read", params: { turnHandle: "t" } },
  ]);
  assert.deepEqual(responses(), [
    { jsonrpc: "2.0", id: 1, result: { ok: "agent.listBackends" } },
    { jsonrpc: "2.0", id: 2, result: { ok: "agent.read" } },
  ]);
  server.close();
  assert.equal(output.ended, true);
});

test("malformed and invalid messages produce JSON-RPC errors, not crashes", async () => {
  const { input, output, responses } = streams();
  const server = createStdioJsonRpcServer({ input, output, call: async () => ({ ok: true }) });
  input.emit("data", "{not json}\n");
  input.emit("data", '{"id":5}\n');
  input.emit("data", '{"id":6,"method":""}\n');
  // A notification with a broken shape is silently dropped, per JSON-RPC.
  input.emit("data", '{"method":42}\n');
  await settle();
  assert.deepEqual(responses(), [
    { jsonrpc: "2.0", id: null, error: { code: -32700, message: "Parse error" } },
    { jsonrpc: "2.0", id: 5, error: { code: -32600, message: "Invalid Request" } },
    { jsonrpc: "2.0", id: 6, error: { code: -32600, message: "Invalid Request" } },
  ]);
  server.close();
});

test("call errors map through: contract codes pass through, generic errors become internal", async () => {
  const { input, output, responses } = streams();
  const server = createStdioJsonRpcServer({ input, output, call: async (method) => {
    if (method === "agent.send") throw new PluginRpcError(RPC_ERRORS.permissionDenied, "Denied by policy", { detail: "x" });
    if (method === "agent.read") throw new Error("boom");
    return { ok: true };
  } });
  input.emit("data", '{"id":1,"method":"agent.send","params":{}}\n');
  input.emit("data", '{"id":2,"method":"agent.read","params":{}}\n');
  await settle();
  assert.deepEqual(responses(), [
    { jsonrpc: "2.0", id: 1, error: { code: RPC_ERRORS.permissionDenied, message: "Denied by policy", data: { detail: "x" } } },
    { jsonrpc: "2.0", id: 2, error: { code: -32603, message: "boom" } },
  ]);
  server.close();
});

test("$/cancelRequest aborts exactly the in-flight request it names", async () => {
  const { input, output, responses } = streams();
  const signals = new Map();
  const server = createStdioJsonRpcServer({ input, output, call: (method, params, { signal }) => new Promise((resolve, reject) => {
    signals.set(method, signal);
    signal.addEventListener("abort", () => reject(new PluginRpcError(RPC_ERRORS.cancelled, "aborted")), { once: true });
    if (method === "agent.listBackends") resolve({ ok: true });
  }) });
  input.emit("data", '{"id":1,"method":"agent.listBackends","params":{}}\n');
  input.emit("data", '{"id":2,"method":"agent.read","params":{"turnHandle":"t"}}\n');
  await tick();
  assert.equal(signals.get("agent.read").aborted, false);
  input.emit("data", `{"method":"$/cancelRequest","params":{"requestId":2}}\n`);
  await settle();
  assert.equal(signals.get("agent.read").aborted, true);
  assert.equal(signals.get("agent.listBackends").aborted, false);
  const byId = Object.fromEntries(responses().map((message) => [message.id, message]));
  assert.deepEqual(byId[1], { jsonrpc: "2.0", id: 1, result: { ok: true } });
  assert.equal(byId[2].error.code, -32800);
  assert.equal(server.pending(), 0);
  server.close();
});

test("a cancel for an unknown id is a no-op and notifications never get responses", async () => {
  const { input, output, written } = streams();
  const server = createStdioJsonRpcServer({ input, output, call: async () => ({ ok: true }) });
  input.emit("data", '{"method":"$/cancelRequest","params":{"requestId":99}}\n');
  input.emit("data", '{"method":"some.notification"}\n');
  await settle();
  assert.deepEqual(written, []);
  server.close();
});

test("EOF aborts in-flight work and settle() resolves once everything drains", async () => {
  const { input, output } = streams();
  let aborted = false;
  const server = createStdioJsonRpcServer({ input, output, call: (_method, _params, { signal }) => new Promise((_resolve, reject) => {
    signal.addEventListener("abort", () => { aborted = true; reject(new Error("aborted")); }, { once: true });
  }) });
  input.emit("data", '{"id":1,"method":"agent.read","params":{"turnHandle":"t"}}\n');
  await tick();
  assert.equal(server.pending(), 1);
  input.emit("end");
  await server.settle();
  assert.equal(aborted, true);
  assert.equal(server.closed, true);
  assert.equal(server.pending(), 0);
});

// --- TCP leg ---------------------------------------------------------------

// A loopback socket pair: connect() hands the server end to the test so it can
// read what the client wrote and feed responses back.
function fakeConnect() {
  const created = [];
  const connect = () => {
    const client = new EventEmitter();
    client.setEncoding = () => {};
    client.write = (chunk) => { client.written.push(chunk); return true; };
    client.written = [];
    client.destroy = () => { client.destroyed = true; client.emit("close"); };
    client.destroyed = false;
    created.push(client);
    setImmediate(() => client.emit("connect"));
    return client;
  };
  return { connect, created, lines: (socket) => socket.written.map((chunk) => JSON.parse(chunk.trimEnd())) };
}

test("connectA2ABridge authenticates first and only forwards agent.* methods", async () => {
  const { connect, created, lines } = fakeConnect();
  const bridge = connectA2ABridge({ host: "127.0.0.1", port: 1, token: "secret-token", connect });
  const first = bridge.call("agent.listBackends", {});
  await settle();
  const socket = created[0];
  // The handshake goes out first; the call itself waits for it.
  assert.deepEqual(lines(socket), [
    { jsonrpc: "2.0", id: 1, method: "auth/verify", params: { token: "secret-token" } },
  ]);
  socket.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
  await settle();
  assert.deepEqual(lines(socket)[1], { jsonrpc: "2.0", id: 2, method: "agent.listBackends", params: {} });
  socket.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 2, result: { items: [] } })}\n`);
  assert.deepEqual(await first, { items: [] });

  // Non-agent methods never reach the socket.
  await assert.rejects(bridge.call("huntian/exec", {}), { code: RPC_ERRORS.methodNotFound });
  await assert.rejects(bridge.call("auth/verify", {}), { code: RPC_ERRORS.methodNotFound });
  assert.equal(lines(socket).length, 2);
  bridge.close();
});

test("a failed auth/verify rejects the caller and tears the socket down", async () => {
  const { connect, created } = fakeConnect();
  const bridge = connectA2ABridge({ port: 1, token: "bad", connect });
  const pending = bridge.call("agent.listBackends", {});
  await settle();
  created[0].emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32001, message: "Authentication required." } })}\n`);
  await assert.rejects(pending, { code: RPC_ERRORS.unauthenticated });
  bridge.close();
});

test("bridge errors pass their JSON-RPC code through to the caller", async () => {
  const { connect, created } = fakeConnect();
  const bridge = connectA2ABridge({ port: 1, token: "t", connect });
  const pending = bridge.call("agent.send", { chatHandle: "c", text: "hi" });
  await settle();
  const socket = created[0];
  socket.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
  await settle();
  socket.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 2, error: { code: -32008, message: "Budget" } })}\n`);
  await assert.rejects(pending, { code: -32008, message: "Budget" });
  bridge.close();
});

test("aborting a forwarded call sends $/cancelRequest and rejects locally", async () => {
  const { connect, created, lines } = fakeConnect();
  const bridge = connectA2ABridge({ port: 1, token: "t", connect });
  const controller = new AbortController();
  const pending = bridge.call("agent.read", { turnHandle: "t" }, { signal: controller.signal });
  await settle();
  const socket = created[0];
  socket.emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
  await settle();
  controller.abort();
  await assert.rejects(pending, { code: RPC_ERRORS.cancelled });
  assert.deepEqual(lines(socket)[2], { jsonrpc: "2.0", method: "$/cancelRequest", params: { requestId: 2 } });
  bridge.close();
});

test("losing the socket fails in-flight calls and the next call reconnects", async () => {
  const { connect, created, lines } = fakeConnect();
  const bridge = connectA2ABridge({ port: 1, token: "t", connect });
  const pending = bridge.call("agent.listBackends", {});
  await settle();
  created[0].emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: 1, result: { ok: true } })}\n`);
  await settle();
  const [forwarded] = lines(created[0]).slice(1);
  created[0].emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: forwarded.id, result: { items: ["b"] } })}\n`);
  assert.deepEqual(await pending, { items: ["b"] });
  const second = bridge.call("agent.listChats", {});
  await tick();
  created[0].emit("close");
  await assert.rejects(second, { code: RPC_ERRORS.unavailable });
  const reconnect = bridge.call("agent.listChats", {});
  await settle();
  assert.equal(created.length, 2);
  // The reconnecting socket re-authenticates before the call is reissued.
  const [auth] = lines(created[1]);
  assert.equal(auth.method, "auth/verify");
  created[1].emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: auth.id, result: { ok: true } })}\n`);
  await settle();
  const [, retried] = lines(created[1]);
  assert.equal(retried.method, "agent.listChats");
  created[1].emit("data", `${JSON.stringify({ jsonrpc: "2.0", id: retried.id, result: { items: [] } })}\n`);
  assert.deepEqual(await reconnect, { items: [] });
  bridge.close();
});
