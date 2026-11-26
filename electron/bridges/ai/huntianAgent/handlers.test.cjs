"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { registerHuntianAgentHandlers } = require("./handlers.cjs");
const { createSessionStore } = require("./sessionStore.cjs");
const { createAuditLog } = require("./auditLog.cjs");

const PLAN = { id: "p1", chatSessionId: "s1", goal: "restart", steps: [], status: "draft" };

function createFakeIpcMain() {
  const handlers = new Map();
  return {
    handle(channel, fn) {
      if (handlers.has(channel)) throw new Error(`duplicate handler: ${channel}`);
      handlers.set(channel, fn);
    },
    invoke(channel, event, payload) {
      const fn = handlers.get(channel);
      if (!fn) throw new Error(`no handler: ${channel}`);
      return fn(event, payload);
    },
    channels: () => [...handlers.keys()],
  };
}

async function withHandlers(run, { validateSender = () => true } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-handlers-"));
  try {
    const ipc = createFakeIpcMain();
    registerHuntianAgentHandlers({
      ipcMain: ipc,
      validateSender,
      stores: {
        root,
        sessionStore: createSessionStore({ root }),
        auditLog: createAuditLog({ root }),
      },
    });
    return await run(ipc, root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const window7 = { sender: { id: 7 } };
const window9 = { sender: { id: 9 } };

test("registers the full channel surface", async () => {
  await withHandlers(async (ipc) => {
    const expected = [
      "huntian:agent:session:plan:get",
      "huntian:agent:session:plan:set",
      "huntian:agent:session:plan:claim",
      "huntian:agent:session:plan:heartbeat",
      "huntian:agent:session:plan:release",
      "huntian:agent:session:plan:list",
      "huntian:agent:session:deferred:get",
      "huntian:agent:session:deferred:set",
      "huntian:agent:session:todo:get",
      "huntian:agent:session:todo:set",
      "huntian:agent:session:delete",
      "huntian:agent:audit:append",
      "huntian:agent:audit:read",
      "huntian:agent:audit:export",
      "huntian:agent:audit:prune",
    ];
    for (const channel of expected) assert.ok(ipc.channels().includes(channel), channel);
  });
});

test("plan get/set round-trip reports the caller window id", async () => {
  await withHandlers(async (ipc) => {
    const empty = await ipc.invoke("huntian:agent:session:plan:get", window7, { chatSessionId: "s1" });
    assert.deepEqual(empty, { ok: true, record: null, callerWindowId: 7 });

    const set = await ipc.invoke("huntian:agent:session:plan:set", window7, { chatSessionId: "s1", record: { plan: PLAN } });
    assert.deepEqual(set, { ok: true, record: { plan: PLAN } });

    const got = await ipc.invoke("huntian:agent:session:plan:get", window9, { chatSessionId: "s1" });
    assert.deepEqual(got.record, { plan: PLAN });
    assert.equal(got.callerWindowId, 9);
  });
});

test("claim/heartbeat/release use the sender webContents id as window identity", async () => {
  await withHandlers(async (ipc) => {
    await ipc.invoke("huntian:agent:session:plan:set", window7, { chatSessionId: "s1", record: { plan: PLAN } });

    const claimed = await ipc.invoke("huntian:agent:session:plan:claim", window7, { chatSessionId: "s1" });
    assert.equal(claimed.ok, true);
    assert.equal(claimed.ownerWindowId, 7);
    assert.equal(claimed.callerWindowId, 7);

    const other = await ipc.invoke("huntian:agent:session:plan:claim", window9, { chatSessionId: "s1" });
    assert.equal(other.ok, false);
    assert.equal(other.reason, "owned");
    assert.equal(other.callerWindowId, 9);

    const deniedBeat = await ipc.invoke("huntian:agent:session:plan:heartbeat", window9, { chatSessionId: "s1" });
    assert.equal(deniedBeat.ok, false);
    assert.equal(deniedBeat.reason, "not-owner");

    const beat = await ipc.invoke("huntian:agent:session:plan:heartbeat", window7, { chatSessionId: "s1" });
    assert.equal(beat.ok, true);

    const deniedRelease = await ipc.invoke("huntian:agent:session:plan:release", window9, { chatSessionId: "s1" });
    assert.equal(deniedRelease.ok, false);
    const released = await ipc.invoke("huntian:agent:session:plan:release", window7, { chatSessionId: "s1" });
    assert.equal(released.ok, true);
    const after = await ipc.invoke("huntian:agent:session:plan:get", window7, { chatSessionId: "s1" });
    assert.equal(after.record.ownerWindowId, undefined);
  });
});

test("plan:list works without a payload", async () => {
  await withHandlers(async (ipc) => {
    await ipc.invoke("huntian:agent:session:plan:set", window7, { chatSessionId: "s1", record: { plan: PLAN } });
    const listed = await ipc.invoke("huntian:agent:session:plan:list", window7);
    assert.equal(listed.ok, true);
    assert.deepEqual(listed.entries.map((e) => e.chatSessionId), ["s1"]);
  });
});

test("deferred/todo set+get and session delete", async () => {
  await withHandlers(async (ipc, root) => {
    const questions = [{ id: "q1", question: "which service?" }];
    await ipc.invoke("huntian:agent:session:deferred:set", window7, { chatSessionId: "s1", questions });
    const got = await ipc.invoke("huntian:agent:session:deferred:get", window7, { chatSessionId: "s1" });
    assert.deepEqual(got, { ok: true, questions });

    const missing = await ipc.invoke("huntian:agent:session:deferred:get", window7, { chatSessionId: "s2" });
    assert.deepEqual(missing, { ok: true, questions: null });

    const todo = { items: [{ id: "t1", title: "check logs" }] };
    await ipc.invoke("huntian:agent:session:todo:set", window7, { chatSessionId: "s1", todo });
    const gotTodo = await ipc.invoke("huntian:agent:session:todo:get", window7, { chatSessionId: "s1" });
    assert.deepEqual(gotTodo, { ok: true, todo });

    const deleted = await ipc.invoke("huntian:agent:session:delete", window7, { chatSessionId: "s1" });
    assert.deepEqual(deleted, { ok: true });
    await assert.rejects(fs.stat(path.join(root, "sessions", "s1")), { code: "ENOENT" });
  });
});

test("audit append/read/export/prune through IPC", async () => {
  await withHandlers(async (ipc, root) => {
    const records = [{ id: "r1", chatSessionId: "s1", seq: 1, at: 1, kind: "tool-call" }];
    const appended = await ipc.invoke("huntian:agent:audit:append", window7, { chatSessionId: "s1", records });
    assert.deepEqual(appended, { ok: true, appended: 1 });

    const read = await ipc.invoke("huntian:agent:audit:read", window7, { chatSessionId: "s1" });
    assert.deepEqual(read, { ok: true, records });

    const exported = await ipc.invoke("huntian:agent:audit:export", window7, { chatSessionId: "s1" });
    assert.equal(exported.ok, true);
    assert.equal(exported.recordCount, 2);
    assert.ok(exported.filePath.startsWith(path.join(root, "exports")));

    const pruned = await ipc.invoke("huntian:agent:audit:prune", window7);
    assert.deepEqual(pruned, { ok: true, removed: 0 });
  });
});

test("validateSender=false rejects every channel without touching the stores", async () => {
  await withHandlers(async (ipc, root) => {
    const result = await ipc.invoke("huntian:agent:session:plan:set", window7, { chatSessionId: "s1", record: { plan: PLAN } });
    assert.deepEqual(result, { ok: false, error: "Unauthorized" });
    await assert.rejects(fs.stat(path.join(root, "sessions")), { code: "ENOENT" });
  }, { validateSender: () => false });
});

test("store errors surface as { ok:false, error } — invalid session ids never reach the fs", async () => {
  await withHandlers(async (ipc, root) => {
    const result = await ipc.invoke("huntian:agent:session:plan:set", window7, { chatSessionId: "../evil", record: { plan: PLAN } });
    assert.equal(result.ok, false);
    assert.match(result.error, /Invalid chat session id/);
    await assert.rejects(fs.stat(path.join(root, "sessions")), { code: "ENOENT" });
  });
});
