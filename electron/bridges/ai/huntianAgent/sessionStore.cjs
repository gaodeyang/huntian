"use strict";

/**
 * sessions/<chatSessionId>/{plan,deferred,todo}.json (huntianAgent.md §sessions).
 *
 * plan.json carries the ownership claim (ownerWindowId + heartbeatAt, 15 s
 * staleness — spec.md §3.1): a second window renders an executing plan
 * read-only and may take over a stale claim. Every mutation is a serialized
 * read-modify-write inside the per-directory queue, so concurrent windows
 * cannot clobber each other, and GC is a directory delete (audit survives —
 * it lives under memory/audit/).
 */

const fs = require("node:fs/promises");
const { isDeepStrictEqual } = require("node:util");
const path = require("node:path");

const {
  enqueueForDirectory,
  readJsonFile,
  writeJsonAtomic,
} = require("./writeQueue.cjs");

const SESSION_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const OWNERSHIP_STALE_MS = 15000;

function assertSafeSessionId(chatSessionId) {
  if (typeof chatSessionId !== "string" || !SESSION_ID_PATTERN.test(chatSessionId)) {
    throw new Error(`Invalid chat session id: ${String(chatSessionId).slice(0, 64)}`);
  }
  return chatSessionId;
}

function createSessionStore({ root }) {
  const sessionsRoot = path.join(root, "sessions");

  const sessionDir = (chatSessionId) => path.join(sessionsRoot, assertSafeSessionId(chatSessionId));
  const planFile = (chatSessionId) => path.join(sessionDir(chatSessionId), "plan.json");
  const deferredFile = (chatSessionId) => path.join(sessionDir(chatSessionId), "deferred.json");
  const todoFile = (chatSessionId) => path.join(sessionDir(chatSessionId), "todo.json");

  const inQueue = (chatSessionId, task) => enqueueForDirectory(sessionDir(chatSessionId), task);

  // --- plan -----------------------------------------------------------------

  /** The persisted record: { plan, ownerWindowId?, heartbeatAt?, reconciledAt? }. */
  async function readPlan(chatSessionId) {
    return readJsonFile(planFile(chatSessionId));
  }

  async function writePlan(chatSessionId, record, callerWindowId) {
    return inQueue(chatSessionId, async () => {
      const existing = await readJsonFile(planFile(chatSessionId));
      const { expectedPlan, ...patch } = record;
      if (callerWindowId !== undefined) {
        if (existing?.ownerWindowId !== undefined && existing.ownerWindowId !== callerWindowId
          && Date.now() - existing.heartbeatAt <= OWNERSHIP_STALE_MS) throw new Error("Plan owned by another window");
        delete patch.ownerWindowId;
        delete patch.heartbeatAt;
      }
      const current = existing?.plan;
      if (expectedPlan) {
        const revising = patch.plan?.status === "executing" && callerWindowId !== undefined
          && patch.plan.revisions?.at(-1)?.version === (current?.revisions?.at(-1)?.version ?? 1) + 1;
        if (!current || current.status !== "executing" || current.steps.some(step => step.status === "running")
          || (patch.plan?.status !== "aborted" && !revising) || patch.plan.id !== current.id
          || patch.plan.chatSessionId !== chatSessionId || !isDeepStrictEqual(current, JSON.parse(JSON.stringify(expectedPlan)))) {
          throw new Error("Plan changed before transition");
        }
        if (revising) {
          patch.ownerWindowId = callerWindowId;
          patch.heartbeatAt = Date.now();
        }
      }
      if (current && current.id === patch.plan?.id && (current.revisions?.at(-1)?.version ?? 1) > (patch.plan.revisions?.at(-1)?.version ?? 1)) {
        throw new Error("Stale plan revision");
      }
      if (current?.status === "aborted" && patch.plan?.id === current.id && patch.plan.status !== "aborted") {
        throw new Error("Cannot reopen an ended plan");
      }
      const next = { ...existing, ...patch };
      await writeJsonAtomic(planFile(chatSessionId), next);
      return next;
    });
  }

  /**
   * Claims (or re-claims) plan ownership. A claim succeeds when the record is
   * unowned, owned by the caller, or the current owner's heartbeat is stale.
   */
  async function claimPlan(chatSessionId, ownerWindowId, now = Date.now()) {
    return inQueue(chatSessionId, async () => {
      const record = await readJsonFile(planFile(chatSessionId));
      if (!record || !record.plan) {
        return { ok: false, reason: "no-plan" };
      }
      const owner = record.ownerWindowId;
      const fresh = owner !== undefined
        && record.heartbeatAt !== undefined
        && now - record.heartbeatAt <= OWNERSHIP_STALE_MS;
      if (fresh && owner !== ownerWindowId) {
        return { ok: false, reason: "owned", ownerWindowId: owner, heartbeatAt: record.heartbeatAt };
      }
      const next = { ...record, ownerWindowId, heartbeatAt: now };
      await writeJsonAtomic(planFile(chatSessionId), next);
      return { ok: true, ownerWindowId, heartbeatAt: now };
    });
  }

  async function heartbeatPlan(chatSessionId, ownerWindowId, now = Date.now()) {
    return inQueue(chatSessionId, async () => {
      const record = await readJsonFile(planFile(chatSessionId));
      if (!record || record.ownerWindowId !== ownerWindowId) {
        return { ok: false, reason: "not-owner", ownerWindowId: record?.ownerWindowId };
      }
      const next = { ...record, heartbeatAt: now };
      await writeJsonAtomic(planFile(chatSessionId), next);
      return { ok: true, heartbeatAt: now };
    });
  }

  async function releasePlan(chatSessionId, ownerWindowId) {
    return inQueue(chatSessionId, async () => {
      const record = await readJsonFile(planFile(chatSessionId));
      if (!record || record.ownerWindowId !== ownerWindowId) {
        return { ok: false, reason: "not-owner" };
      }
      const { ownerWindowId: _owner, heartbeatAt: _heartbeat, ...rest } = record;
      await writeJsonAtomic(planFile(chatSessionId), rest);
      return { ok: true };
    });
  }

  /** Boot scan for planReconcile: one directory walk, corrupt files skipped. */
  async function listPlans() {
    let entries = [];
    let names = [];
    try {
      names = await fs.readdir(sessionsRoot);
    } catch (error) {
      if (error && error.code === "ENOENT") return [];
      throw error;
    }
    for (const name of names) {
      if (!SESSION_ID_PATTERN.test(name)) continue;
      try {
        const record = await readJsonFile(path.join(sessionsRoot, name, "plan.json"));
        if (record && record.plan) entries.push({ chatSessionId: name, record });
      } catch {
        // A corrupt plan.json must not block reconciliation of the others.
      }
    }
    return entries;
  }

  // --- deferred questions / todo ----------------------------------------------

  async function readDeferred(chatSessionId) {
    return readJsonFile(deferredFile(chatSessionId));
  }

  async function writeDeferred(chatSessionId, questions) {
    return inQueue(chatSessionId, async () => {
      await writeJsonAtomic(deferredFile(chatSessionId), questions);
      return questions;
    });
  }

  async function readTodo(chatSessionId) {
    return readJsonFile(todoFile(chatSessionId));
  }

  async function writeTodo(chatSessionId, todo) {
    return inQueue(chatSessionId, async () => {
      await writeJsonAtomic(todoFile(chatSessionId), todo);
      return todo;
    });
  }

  // --- GC ---------------------------------------------------------------------

  /** Deleting the chat deletes plan, deferred, todo and tool-result spills. */
  async function deleteSession(chatSessionId) {
    await fs.rm(sessionDir(chatSessionId), { recursive: true, force: true });
    return { ok: true };
  }

  return {
    sessionsRoot,
    readPlan,
    writePlan,
    claimPlan,
    heartbeatPlan,
    releasePlan,
    listPlans,
    readDeferred,
    writeDeferred,
    readTodo,
    writeTodo,
    deleteSession,
    OWNERSHIP_STALE_MS,
  };
}

module.exports = { createSessionStore, assertSafeSessionId, OWNERSHIP_STALE_MS };
