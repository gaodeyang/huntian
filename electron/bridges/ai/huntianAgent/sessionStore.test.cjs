"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  createSessionStore,
  assertSafeSessionId,
  OWNERSHIP_STALE_MS,
} = require("./sessionStore.cjs");

async function withStore(run) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-session-store-"));
  try {
    return await run(createSessionStore({ root }), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

const PLAN = { id: "p1", chatSessionId: "s1", goal: "restart", steps: [], status: "draft" };

test("assertSafeSessionId accepts plain ids and rejects traversal", () => {
  assert.equal(assertSafeSessionId("abc-123_X.y"), "abc-123_X.y");
  assert.throws(() => assertSafeSessionId("../evil"), /Invalid chat session id/);
  assert.throws(() => assertSafeSessionId("a/b"), /Invalid chat session id/);
  assert.throws(() => assertSafeSessionId(""), /Invalid chat session id/);
  assert.throws(() => assertSafeSessionId(".hidden"), /Invalid chat session id/);
  assert.throws(() => assertSafeSessionId(42), /Invalid chat session id/);
});

test("readPlan returns undefined when nothing is stored", async () => {
  await withStore(async (store) => {
    assert.equal(await store.readPlan("s1"), undefined);
  });
});

test("writePlan merges into the existing record", async () => {
  await withStore(async (store) => {
    await store.writePlan("s1", { plan: PLAN });
    const next = await store.writePlan("s1", { reconciledAt: 123 });
    assert.deepEqual(next, { plan: PLAN, reconciledAt: 123 });
    assert.deepEqual(await store.readPlan("s1"), { plan: PLAN, reconciledAt: 123 });
  });
});

test("concurrent writePlan calls both land (per-directory queue)", async () => {
  await withStore(async (store) => {
    await Promise.all([
      store.writePlan("s1", { plan: PLAN }),
      store.writePlan("s1", { ownerWindowId: 3 }),
    ]);
    assert.deepEqual(await store.readPlan("s1"), { plan: PLAN, ownerWindowId: 3 });
  });
});

test("claimPlan: no plan, fresh claim, owned, stale takeover, re-claim", async () => {
  await withStore(async (store) => {
    assert.deepEqual(await store.claimPlan("s1", 7, 1000), { ok: false, reason: "no-plan" });

    await store.writePlan("s1", { plan: PLAN });
    const t0 = 100000;
    assert.deepEqual(await store.claimPlan("s1", 7, t0), { ok: true, ownerWindowId: 7, heartbeatAt: t0 });

    // A second window cannot take a fresh claim.
    const owned = await store.claimPlan("s1", 9, t0 + 1000);
    assert.deepEqual(owned, { ok: false, reason: "owned", ownerWindowId: 7, heartbeatAt: t0 });

    // The owner can always re-claim.
    const re = await store.claimPlan("s1", 7, t0 + 2000);
    assert.deepEqual(re, { ok: true, ownerWindowId: 7, heartbeatAt: t0 + 2000 });

    // After the staleness window another window may take over.
    const stale = await store.claimPlan("s1", 9, t0 + 2000 + OWNERSHIP_STALE_MS + 1);
    assert.equal(stale.ok, true);
    assert.equal(stale.ownerWindowId, 9);
    const record = await store.readPlan("s1");
    assert.equal(record.ownerWindowId, 9);
  });
});

test("heartbeatPlan only works for the owner", async () => {
  await withStore(async (store) => {
    await store.writePlan("s1", { plan: PLAN });
    await store.claimPlan("s1", 7, 1000);
    const denied = await store.heartbeatPlan("s1", 9, 2000);
    assert.deepEqual(denied, { ok: false, reason: "not-owner", ownerWindowId: 7 });
    const ok = await store.heartbeatPlan("s1", 7, 2000);
    assert.deepEqual(ok, { ok: true, heartbeatAt: 2000 });
    assert.equal((await store.readPlan("s1")).heartbeatAt, 2000);
  });
});

test("heartbeatPlan on a missing plan reports not-owner", async () => {
  await withStore(async (store) => {
    assert.deepEqual(await store.heartbeatPlan("s1", 7, 1), { ok: false, reason: "not-owner", ownerWindowId: undefined });
  });
});

test("releasePlan strips ownership but keeps the plan", async () => {
  await withStore(async (store) => {
    await store.writePlan("s1", { plan: PLAN });
    await store.claimPlan("s1", 7, 1000);
    assert.deepEqual(await store.releasePlan("s1", 9), { ok: false, reason: "not-owner" });
    assert.deepEqual(await store.releasePlan("s1", 7), { ok: true });
    assert.deepEqual(await store.readPlan("s1"), { plan: PLAN });
  });
});

test("listPlans returns stored plans, skipping corrupt files and invalid names", async () => {
  await withStore(async (store, root) => {
    assert.deepEqual(await store.listPlans(), []);

    await store.writePlan("good-1", { plan: PLAN });
    await store.writePlan("good-2", { plan: { ...PLAN, id: "p2" } });
    // A session dir without plan.json is simply absent from the scan.
    await store.writeTodo("no-plan", { items: [] });

    const corruptDir = path.join(root, "sessions", "corrupt");
    await fs.mkdir(corruptDir, { recursive: true });
    await fs.writeFile(path.join(corruptDir, "plan.json"), "not json{{{", "utf8");

    const invalidDir = path.join(root, "sessions", "@bad");
    await fs.mkdir(invalidDir, { recursive: true });
    await fs.writeFile(path.join(invalidDir, "plan.json"), JSON.stringify({ plan: PLAN }), "utf8");

    const entries = await store.listPlans();
    const ids = entries.map((entry) => entry.chatSessionId).sort();
    assert.deepEqual(ids, ["good-1", "good-2"]);
    assert.deepEqual(entries.find((e) => e.chatSessionId === "good-1").record, { plan: PLAN });
  });
});

test("a record without a plan field is not listed", async () => {
  await withStore(async (store) => {
    await store.writePlan("s1", { reconciledAt: 5 });
    assert.deepEqual(await store.listPlans(), []);
  });
});

test("deferred questions and todo round-trip", async () => {
  await withStore(async (store) => {
    assert.equal(await store.readDeferred("s1"), undefined);
    assert.equal(await store.readTodo("s1"), undefined);
    const questions = [{ id: "q1", question: "which service?", status: "parked" }];
    await store.writeDeferred("s1", questions);
    assert.deepEqual(await store.readDeferred("s1"), questions);
    const todo = { items: [{ id: "t1", title: "check logs", done: false }] };
    await store.writeTodo("s1", todo);
    assert.deepEqual(await store.readTodo("s1"), todo);
  });
});

test("deleteSession removes the session directory but not the audit tree", async () => {
  await withStore(async (store, root) => {
    await store.writePlan("s1", { plan: PLAN });
    await store.writeTodo("s1", { items: [] });
    const auditDir = path.join(root, "memory", "audit");
    await fs.mkdir(auditDir, { recursive: true });
    await fs.writeFile(path.join(auditDir, "s1.ndjson"), '{"id":"a"}\n', "utf8");

    assert.deepEqual(await store.deleteSession("s1"), { ok: true });
    await assert.rejects(fs.stat(path.join(root, "sessions", "s1")), { code: "ENOENT" });
    const audit = await fs.readFile(path.join(auditDir, "s1.ndjson"), "utf8");
    assert.equal(audit, '{"id":"a"}\n');

    // Deleting a session that never existed is not an error.
    assert.deepEqual(await store.deleteSession("never-existed"), { ok: true });
  });
});

test("ending a plan checks owner and revision inside the write queue", async () => {
  await withStore(async store => {
    const paused = { ...PLAN, status: "executing", steps: [{ status: "failed" }] };
    const end = { plan: { ...paused, status: "aborted" }, expectedPlan: paused };
    await store.writePlan("s1", { plan: paused }, 1);
    await store.claimPlan("s1", 1);
    await assert.rejects(store.writePlan("s1", end, 2), /another window/);
    await assert.rejects(store.writePlan("s1", { ...end, expectedPlan: PLAN }, 1), /changed/);
    await store.writePlan("s1", end, 1);
    await store.releasePlan("s1", 1);
    await assert.rejects(store.writePlan("s1", { plan: paused }, 2), /reopen/);
    assert.deepEqual(await store.readPlan("s1"), { plan: end.plan });
    await store.writePlan("s1", { plan: { ...PLAN, id: "fresh" } }, 1);
    assert.equal((await store.readPlan("s1")).plan.id, "fresh");
  });
});

test("two windows cannot both commit the next version of one failure", async () => {
  await withStore(async store => {
    const failed = { ...PLAN, status: "executing", steps: [{ status: "failed" }] };
    const next = { ...failed, revisions: [{ version: 2 }], steps: [{ status: "approved" }] };
    await store.writePlan("s1", { plan: failed }, 1);
    const writes = await Promise.allSettled([1, 2].map(id => store.writePlan("s1", { plan: next, expectedPlan: failed }, id)));
    assert.equal(writes.filter(item => item.status === "fulfilled").length, 1);
    const saved = await store.readPlan("s1");
    assert.deepEqual(saved.plan, next);
    await assert.rejects(store.writePlan("s1", { plan: failed }, saved.ownerWindowId), /Stale/);
    assert.equal(saved.expectedPlan, undefined);
  });
});
