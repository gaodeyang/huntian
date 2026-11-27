"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const { registerHuntianAgentHandlers, createHuntianAgentStores } = require("./handlers.cjs");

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
  const stores = createHuntianAgentStores({ root });
  try {
    const ipc = createFakeIpcMain();
    registerHuntianAgentHandlers({ ipcMain: ipc, validateSender, stores });
    return await run(ipc, root);
  } finally {
    // The store factory kicks off migrations in the background; let them
    // settle before removing the tree or Windows races rm vs mkdir (ENOTEMPTY).
    await stores.migrationsReady;
    await stores.memoryStore.flushIndex?.();
    await fs.rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 25 });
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
      "huntian:agent:memory:propose",
      "huntian:agent:memory:update",
      "huntian:agent:memory:recall",
      "huntian:agent:memory:injection",
      "huntian:agent:memory:list",
      "huntian:agent:memory:remove",
      "huntian:agent:memory:clear",
      "huntian:agent:memory:bind-host",
      "huntian:agent:memory:resolve-scope",
      "huntian:agent:memory:prune",
      "huntian:agent:instructions:get",
      "huntian:agent:instructions:set",
      "huntian:agent:instructions:injection",
      "huntian:agent:skills:proposed:list",
      "huntian:agent:skills:proposed:propose",
      "huntian:agent:skills:proposed:publish",
      "huntian:agent:skills:proposed:dismiss",
      "huntian:agent:skills:proposed:prune",
      "huntian:agent:policy:load",
      "huntian:agent:policy:save",
      "huntian:agent:policy:delete-builtin",
      "huntian:agent:export:memory",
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

test("memory propose/recall/injection through IPC", async () => {
  await withHandlers(async (ipc) => {
    const proposed = await ipc.invoke("huntian:agent:memory:propose", window7, {
      input: {
        target: "user",
        kind: "procedure",
        description: "restart web with systemctl",
        body: "Use systemctl restart web, never nginx reload.",
        confidence: 0.8,
        source: { agentId: "huntian", chatSessionId: "s1", turnId: "t1" },
      },
    });
    assert.equal(proposed.ok, true);
    assert.equal(proposed.result.accepted, true);

    const recalled = await ipc.invoke("huntian:agent:memory:recall", window7, { query: { query: "systemctl", topN: 5 } });
    assert.equal(recalled.ok, true);
    assert.equal(recalled.entries.length, 1);
    assert.equal(recalled.entries[0].description, "restart web with systemctl");

    const injection = await ipc.invoke("huntian:agent:memory:injection", window7, { query: {} });
    assert.equal(injection.ok, true);
    assert.match(injection.injection.user.text, /restart web with systemctl/u);
    assert.equal(injection.injection.host, null);

    const listed = await ipc.invoke("huntian:agent:memory:list", window7, {});
    assert.equal(listed.ok, true);
    assert.equal(listed.partitions[0].target, "user");

    const removed = await ipc.invoke("huntian:agent:memory:remove", window7, { id: recalled.entries[0].id });
    assert.equal(removed.ok, true);
    assert.equal(removed.result.ok, true);
    const afterRemove = await ipc.invoke("huntian:agent:memory:recall", window7, { query: { query: "systemctl" } });
    assert.equal(afterRemove.entries.length, 0);
  });
});

test("memory bind-host routes proposals into the host partition", async () => {
  await withHandlers(async (ipc) => {
    const { scopeFromIp } = require("./scopeKey.cjs");
    const scope = { ...scopeFromIp("10.0.0.21"), serverIp: "10.0.0.21", source: "ssh-connection", resolvedAt: Date.now() };
    const bound = await ipc.invoke("huntian:agent:memory:bind-host", window7, {
      binding: { hostId: "h_21", hostLabel: "web21", scope, hostname: "web21" },
    });
    assert.equal(bound.ok, true);
    assert.equal(bound.result.ok, true);

    const proposed = await ipc.invoke("huntian:agent:memory:propose", window7, {
      input: {
        scope,
        kind: "fact",
        description: "web21 runs nginx 1.24",
        body: "nginx/1.24 from the distro package.",
        source: { agentId: "huntian" },
      },
    });
    assert.equal(proposed.result.accepted, true);
    assert.equal(proposed.result.target, scope.scopeKey);

    const injection = await ipc.invoke("huntian:agent:memory:injection", window7, { query: { serverIp: "10.0.0.21" } });
    assert.equal(injection.injection.host.scopeKey, scope.scopeKey);
    assert.match(injection.injection.host.text, /nginx 1\.24/u);
  });
});

test("memory resolve-scope derives the partition key from IP or host id", async () => {
  await withHandlers(async (ipc) => {
    const fromIp = await ipc.invoke("huntian:agent:memory:resolve-scope", window7, {
      serverIp: "10.0.0.21",
      hostId: "h_21",
      hostname: "web21",
    });
    assert.equal(fromIp.ok, true);
    assert.equal(fromIp.scope.kind, "ip4");
    assert.equal(fromIp.scope.scopeKey, "ip4_10_0_0_21");
    assert.equal(fromIp.scope.canonical, "10.0.0.21");
    assert.equal(fromIp.scope.serverIp, "10.0.0.21");
    assert.equal(fromIp.scope.hostname, "web21");
    assert.equal(fromIp.scope.source, "ssh-connection");
    assert.equal(typeof fromIp.scope.resolvedAt, "number");

    const socket = await ipc.invoke("huntian:agent:memory:resolve-scope", window7, {
      serverIp: "10.0.0.21",
      source: "socket-direct",
    });
    assert.equal(socket.scope.source, "socket-direct");

    const fallback = await ipc.invoke("huntian:agent:memory:resolve-scope", window7, {
      hostId: "h/local box",
    });
    assert.equal(fallback.scope.kind, "host");
    assert.equal(fallback.scope.scopeKey, "host_h_local_box");
    assert.equal(fallback.scope.source, "host-fallback");
    assert.equal(fallback.scope.serverIp, undefined);
  });
});

test("instructions get/set/injection through IPC, cap never edits the file", async () => {
  await withHandlers(async (ipc) => {
    const empty = await ipc.invoke("huntian:agent:instructions:get", window7, {});
    assert.equal(empty.text, null);

    const long = "Always ask before rebooting. ".repeat(400);
    const set = await ipc.invoke("huntian:agent:instructions:set", window7, { text: long });
    assert.equal(set.ok, true);
    assert.equal(set.text, long);

    const injection = await ipc.invoke("huntian:agent:instructions:injection", window7, { budget: 200 });
    assert.equal(injection.text.length, 200);
    assert.match(injection.text, /\[instructions truncated\]$/u);

    const reread = await ipc.invoke("huntian:agent:instructions:get", window7, {});
    assert.equal(reread.text, long, "file untouched by the cap");
  });
});

test("skills propose/list/publish/dismiss through IPC", async () => {
  await withHandlers(async (ipc, root) => {
    const proposed = await ipc.invoke("huntian:agent:skills:proposed:propose", window7, {
      slug: "log-rotation",
      content: "---\nname: log-rotation\n---\n\njournalctl --vacuum-time=7d",
    });
    assert.equal(proposed.result.accepted, true);

    const list = await ipc.invoke("huntian:agent:skills:proposed:list", window7, {});
    assert.equal(list.proposals.length, 1);
    assert.equal(list.proposals[0].slug, "log-rotation");

    const published = await ipc.invoke("huntian:agent:skills:proposed:publish", window7, { slug: "log-rotation" });
    assert.equal(published.result.published, true);
    await fs.access(path.join(root, "skills", "log-rotation", "SKILL.md"));

    await ipc.invoke("huntian:agent:skills:proposed:propose", window7, { slug: "doomed", content: "x" });
    const dismissed = await ipc.invoke("huntian:agent:skills:proposed:dismiss", window7, { slug: "doomed" });
    assert.equal(dismissed.result.dismissed, true);

    // A rewritable assignment (token=...) is redacted and stored; raw key
    // material the redactor cannot rewrite is REFUSED outright.
    const secret = await ipc.invoke("huntian:agent:skills:proposed:propose", window7, {
      slug: "leaky",
      content: "Use AWS key AKIAIOSFODNN7EXAMPLE for the deploy bucket.",
    });
    assert.equal(secret.result.accepted, false);
    assert.equal(secret.result.reason, "secret_detected");
  });
});

test("the skills-import migration runs through the store factory", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-handlers-mig-"));
  try {
    const legacy = path.join(path.dirname(root), "Skills");
    await fs.mkdir(path.join(legacy, "nginx-ops"), { recursive: true });
    await fs.writeFile(path.join(legacy, "nginx-ops", "SKILL.md"), "legacy body", "utf8");

    const stores = createHuntianAgentStores({ root });
    await stores.migrationsReady;
    await fs.access(path.join(root, "skills", "nginx-ops", "SKILL.md"));
    const manifest = await stores.manifestStore.read();
    assert.ok(manifest.appliedMigrations["skills-import"]);

    // A second factory on the same root skips the migration (manifest-keyed).
    const again = createHuntianAgentStores({ root });
    const result = await again.migrationsReady;
    assert.deepEqual(result.results.map((r) => r.status), ["skipped"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("policy load/save/delete-builtin through IPC with audit trail", async () => {
  await withHandlers(async (ipc) => {
    const loaded = await ipc.invoke("huntian:agent:policy:load", window7, {});
    assert.equal(loaded.ok, true);
    assert.equal(loaded.rules.length, 4, "builtin set materialized on first load");

    const saved = await ipc.invoke("huntian:agent:policy:save", window7, {
      rules: [{ behavior: "deny", capabilityId: "sftp.delete", target: "host:h_1", reason: "no deletes" }],
    });
    assert.equal(saved.rules.length, 5, "operator rule + restored builtins");

    const unconfirmed = await ipc.invoke("huntian:agent:policy:delete-builtin", window7, { ruleId: "builtin-mkfs", confirmed: false });
    assert.deepEqual(unconfirmed.result, { error: "not-confirmed" });

    const deleted = await ipc.invoke("huntian:agent:policy:delete-builtin", window7, { ruleId: "builtin-mkfs", confirmed: true, reason: "build host" });
    assert.equal(deleted.result.auditRecord.action, "builtin-deny-removed");
    assert.equal(deleted.result.auditRecord.removedRule.builtin, false);

    const reloaded = await ipc.invoke("huntian:agent:policy:load", window7, {});
    assert.deepEqual(reloaded.removedBuiltins, ["builtin-mkfs"]);
    assert.ok(!reloaded.rules.some((rule) => rule.id === "builtin-mkfs"));

    const audit = await ipc.invoke("huntian:agent:audit:read", window7, { chatSessionId: "system" });
    assert.ok(audit.records.some((record) => record.action === "builtin-deny-removed"));
  });
});

test("memory export through IPC writes the bundle and audits it", async () => {
  await withHandlers(async (ipc) => {
    await ipc.invoke("huntian:agent:memory:propose", window7, {
      input: {
        target: "user",
        kind: "fact",
        description: "user prefers UTC logs",
        body: "Always display log timestamps in UTC.",
        source: { agentId: "huntian" },
      },
    });
    const exported = await ipc.invoke("huntian:agent:export:memory", window7, { chatSessionId: "s_export" });
    assert.equal(exported.ok, true);
    assert.equal(exported.entryCount, 1);
    const text = await fs.readFile(exported.filePath, "utf8");
    assert.match(text, /user prefers UTC logs/u);

    const audit = await ipc.invoke("huntian:agent:audit:read", window7, { chatSessionId: "s_export" });
    assert.ok(audit.records.some((record) => record.kind === "export" && record.scope === "memory"));
  });
});
