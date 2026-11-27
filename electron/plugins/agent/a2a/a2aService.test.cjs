"use strict";
const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { createA2AAgentService } = require("./a2aService.cjs");
const { RPC_ERRORS } = require("../../rpcRouter.cjs");

// Fixture: a fake trusted host adapter (the real one needs Electron) plus the
// real A2A service, real permission engine and real conversation store — the
// same shape agentService.test.cjs uses, driven through the A2A wire surface.
function fixture(t) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), "huntian-a2a-service-"));
  let time = 1;
  const hostRequests = [];
  const releasedHandles = [];
  const backendHandle = randomUUID();
  const targetState = new Map([["a", { owner: "7", revision: "worker-a:1" }]]);
  const sessions = new Map();
  const events = [];
  const run = async (payload) => { const handle = randomUUID(); sessions.set(handle, structuredClone(payload.session)); return { hostHandle: handle }; };
  const host = {
    generation: 1,
    getSenderId: () => 7,
    assertActive: async (context) => { await context.assertActive(); },
    onDidInvalidate: () => () => {},
    requestAgent: async (kind, payload, context) => {
      hostRequests.push({ kind, payload: structuredClone(payload) });
      if (kind === "agent.backends") return { backends: [
        { hostHandle: backendHandle, backend: "huntian", label: "Huntian fixture", status: "supported", reason: "ready" },
      ] };
      if (kind === "agent.current") return { current: true };
      if (kind === "agent.targets") return { targets: [...targetState.keys()].map((id) => ({ sessionId: id, hostname: `${id}.invalid`, label: `Synthetic ${id}`, connected: true })) };
      if (kind === "agent.run") return run(payload);
      if (kind === "agent.next") return { done: false, event: events.shift() ?? { kind: "end", reason: "completed" }, session: sessions.get(payload.hostHandle) };
      if (kind === "agent.release") { await context.assertActive(); releasedHandles.push(payload.hostHandle); }
      return { ok: true };
    },
    releaseRuntime: () => {},
    shutdown: () => {},
  };
  const mcp = {
    registerPluginAgentDelegation: () => ({ dispose: () => {} }),
    setChatSessionCancelled: () => {},
    applyChatSessionCancelled: () => {},
    getPluginAgentJobTarget: () => null,
    cleanupScopedMetadata: async () => {},
  };
  const service = createA2AAgentService({
    hostAdapter: host,
    conversationDirectory: directory,
    getMcpBridge: () => mcp,
    getTargetManager: () => null,
    getSessionBinding: (id) => {
      const snapshot = targetState.get(id);
      return snapshot && { ...snapshot,
        isCurrent: (target) => targetState.get(id)?.owner === target.owner && targetState.get(id)?.revision === target.revision };
    },
    clock: () => time,
  });
  t.after(() => { service.shutdown(); fs.rmSync(directory, { recursive: true, force: true }); });
  const open = async (peer) => {
    const backends = await peer.handleCall("agent.listBackends", {});
    const selection = await peer.handleCall("agent.selectTargets", {});
    return peer.handleCall("agent.openChat", {
      backendRef: backends.items[0].backendRef,
      selectionHandle: selection.selectionHandle,
    });
  };
  return { service, open, events, sessions, hostRequests, releasedHandles, host,
    tick: (ms) => { time += ms; } };
}

test("a peer drives the full agent lifecycle over the A2A wire surface", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  const chat = await f.open(peer);
  assert.match(chat.chatHandle, /^[0-9a-f-]{36}$/u);
  assert.equal(chat.backendLabel, "Huntian fixture");

  const turn = await peer.handleCall("agent.send", { chatHandle: chat.chatHandle, text: "Hello from a peer agent" });
  assert.match(turn.turnHandle, /^[0-9a-f-]{36}$/u);
  // The trusted renderer appends the exchange to the live session, and the
  // next read ships that session back — mirror it so history is preserved.
  const [, session] = [...f.sessions][0];
  session.messages = [{ role: "user", content: "Hello from a peer agent" }, { role: "assistant", content: "Hello back" }];
  f.events.push({ kind: "text", text: "Hello back" });
  assert.deepEqual(await peer.handleCall("agent.read", { turnHandle: turn.turnHandle }), { kind: "text", text: "Hello back" });
  assert.deepEqual(await peer.handleCall("agent.read", { turnHandle: turn.turnHandle }), { kind: "end", reason: "completed" });

  const history = await peer.handleCall("agent.history", { chatHandle: chat.chatHandle });
  assert.deepEqual(history.items, [
    { role: "user", text: "Hello from a peer agent" },
    { role: "assistant", text: "Hello back" },
  ]);
  assert.deepEqual(await peer.handleCall("agent.stop", { turnHandle: turn.turnHandle }), { ok: true });
  assert.deepEqual(await peer.handleCall("agent.closeChat", { chatHandle: chat.chatHandle }), { ok: true });
  await assert.rejects(peer.handleCall("agent.history", { chatHandle: chat.chatHandle }), { code: RPC_ERRORS.permissionDenied });
});

test("a peer conversation never receives delegated tool capabilities", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  const chat = await f.open(peer);
  const internal = f.service.agentService.chats.get(chat.chatHandle);
  // The synthetic manifest does not declare ai.agent.actions and the synthetic
  // database denies it, so the delegated capability set is always empty.
  assert.deepEqual(internal.capabilities, []);
  const turn = await peer.handleCall("agent.send", { chatHandle: chat.chatHandle, text: "Run something" });
  assert.deepEqual(f.service.agentService.turns.get(turn.turnHandle).chat.capabilities, []);
});

test("two peers are isolated: handles never cross a peer boundary", async (t) => {
  const f = fixture(t);
  const a = f.service.attachPeer();
  const b = f.service.attachPeer();
  const chat = await f.open(a);
  await f.open(b);
  await assert.rejects(b.handleCall("agent.history", { chatHandle: chat.chatHandle }), { code: RPC_ERRORS.permissionDenied });
  const turn = await a.handleCall("agent.send", { chatHandle: chat.chatHandle, text: "Private turn" });
  await assert.rejects(b.handleCall("agent.read", { turnHandle: turn.turnHandle }), { code: RPC_ERRORS.permissionDenied });
  await assert.rejects(b.handleCall("agent.stop", { turnHandle: turn.turnHandle }), { code: RPC_ERRORS.permissionDenied });
});

test("detaching a peer releases its runtime, chats and in-flight turns", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  const chat = await f.open(peer);
  const turn = await peer.handleCall("agent.send", { chatHandle: chat.chatHandle, text: "Long running" });
  const internal = f.service.agentService.turns.get(turn.turnHandle);
  assert.equal(internal.done, false);
  assert.equal(f.service.detachPeer(peer.peerId), true);
  // releaseRuntime ends the turn and drops it from the handle map.
  assert.equal(internal.done, true);
  assert.equal(f.service.agentService.turns.get(turn.turnHandle), undefined);
  assert.equal(f.service.agentService.chats.size, 0);
  await assert.rejects(peer.handleCall("agent.listBackends", {}), { code: RPC_ERRORS.unavailable });
  assert.equal(f.service.detachPeer(peer.peerId), false);
});

test("the wire surface rejects unknown methods and uncontracted params", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  await assert.rejects(peer.handleCall("agent.destroy", {}), { code: RPC_ERRORS.methodNotFound });
  await assert.rejects(peer.handleCall("huntian/exec", {}), { code: RPC_ERRORS.methodNotFound });
  await assert.rejects(peer.handleCall("agent.send", { chatHandle: "not-a-uuid", text: "x" }), { code: RPC_ERRORS.invalidArgument });
  await assert.rejects(peer.handleCall("agent.send", { chatHandle: randomUUID(), text: "x", extra: 1 }), { code: RPC_ERRORS.invalidArgument });
  await assert.rejects(peer.handleCall("agent.read", {}), { code: RPC_ERRORS.invalidArgument });
  // A structurally valid but unknown handle is an authority failure, not a
  // validation failure.
  await assert.rejects(peer.handleCall("agent.read", { turnHandle: randomUUID() }), { code: RPC_ERRORS.permissionDenied });
});

test("cancelling the send request after handoff cannot kill the delivered turn", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  const chat = await f.open(peer);
  const controller = new AbortController();
  const turn = await peer.handleCall("agent.send", { chatHandle: chat.chatHandle, text: "Survive the cancel" }, controller.signal);
  controller.abort();
  await new Promise((resolve) => setTimeout(resolve, 0));
  // The registry-equivalent handoff detached the startup listener, so the
  // delivered turn is still alive and readable.
  assert.equal(f.service.agentService.turns.get(turn.turnHandle).done, false);
  f.events.push({ kind: "text", text: "Still here" });
  assert.deepEqual(await peer.handleCall("agent.read", { turnHandle: turn.turnHandle }), { kind: "text", text: "Still here" });
  // An abort during an in-flight read only cancels the read, not the turn.
  const readController = new AbortController();
  const reading = peer.handleCall("agent.read", { turnHandle: turn.turnHandle }, readController.signal);
  readController.abort();
  await assert.rejects(reading);
  assert.equal(f.service.agentService.turns.get(turn.turnHandle).done, false);
  await peer.handleCall("agent.stop", { turnHandle: turn.turnHandle });
});

test("an aborted signal before the call never starts a turn", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  const chat = await f.open(peer);
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(peer.handleCall("agent.send", { chatHandle: chat.chatHandle, text: "Too late" }, controller.signal));
  assert.equal(f.service.agentService.turns.size, 0);
});

test("shutdown closes every peer and refuses new ones", async (t) => {
  const f = fixture(t);
  const peer = f.service.attachPeer();
  await f.open(peer);
  f.service.shutdown();
  assert.equal(f.service.agentService.chats.size, 0);
  assert.throws(() => f.service.attachPeer(), { code: RPC_ERRORS.unavailable });
  await assert.rejects(peer.handleCall("agent.listBackends", {}), { code: RPC_ERRORS.unavailable });
});
