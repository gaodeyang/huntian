"use strict";

/**
 * policy/rules.json — the operator-owned permission rule set
 * (huntianAgent.md §policy). This is the main-process mirror of the
 * renderer's pure logic (`infrastructure/ai/harness/policy/permissionRules.ts`
 * + `permissionEngine.ts` BUILTIN_DENY_RULES); the drift-guard test asserts
 * the builtin copies stay in sync with the TypeScript source.
 *
 * Invariants:
 *  - the AGENT never writes this file — only the settings UI (a human) does;
 *  - missing builtin DENY rules are restored on load unless tombstoned in
 *    `removedBuiltins` (restoration targets corruption/hand edits, not
 *    deliberate operator decisions);
 *  - deleting a builtin requires an explicit confirm and lands in the audit
 *    log with a `builtin: false` snapshot — it never disappears silently;
 *  - the grant store ("remembered ALLOWs") stays in renderer localStorage;
 *    this file carries rules only.
 */

const path = require("node:path");
const { randomBytes } = require("node:crypto");

const { enqueueForDirectory, readJsonFile, writeJsonAtomic } = require("./writeQueue.cjs");

const RULES_FILE_NAME = "rules.json";
const RULES_FILE_VERSION = 1;
const VALID_BEHAVIORS = new Set(["allow", "deny", "ask"]);

/** CJS copy of permissionEngine.ts BUILTIN_DENY_RULES — keep in sync. */
const BUILTIN_DENY_RULES = Object.freeze([
  Object.freeze({
    id: "builtin-destructive-fs",
    behavior: "deny",
    builtin: true,
    commandPattern: "rm -rf / *",
    reason: "Destructive filesystem op",
  }),
  Object.freeze({
    id: "builtin-mkfs",
    behavior: "deny",
    builtin: true,
    commandPattern: "mkfs*",
    reason: "Filesystem format",
  }),
  Object.freeze({
    id: "builtin-dd-device",
    behavior: "deny",
    builtin: true,
    commandPattern: "dd *of=/dev/*",
    reason: "Raw write to a block device",
  }),
  Object.freeze({
    id: "builtin-fork-bomb",
    behavior: "deny",
    builtin: true,
    commandPattern: "/^:\\s*\\(\\s*\\)/",
    reason: "Fork bomb",
  }),
]);

function createRuleId() {
  return `rule_${randomBytes(8).toString("hex")}`;
}

/** Mirror of permissionRules.ts sanitizePermissionRules. */
function sanitizePermissionRules(raw) {
  if (!Array.isArray(raw)) return [];
  const result = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== "object") continue;
    const behavior = typeof entry.behavior === "string" ? entry.behavior : "";
    if (!VALID_BEHAVIORS.has(behavior)) continue;

    const rule = {
      id: typeof entry.id === "string" && entry.id.trim() ? entry.id.trim().slice(0, 64) : createRuleId(),
      behavior,
    };
    for (const key of ["capabilityId", "target", "commandPattern", "chatSessionId"]) {
      if (typeof entry[key] === "string" && entry[key].trim()) rule[key] = entry[key].trim();
    }
    if (Array.isArray(entry.exceptHosts)) {
      const exceptHosts = entry.exceptHosts
        .filter((value) => typeof value === "string" && value.trim().length > 0)
        .map((value) => value.trim());
      if (exceptHosts.length > 0) rule.exceptHosts = exceptHosts;
    }
    if (typeof entry.reason === "string" && entry.reason.trim()) rule.reason = entry.reason.trim().slice(0, 240);
    if (typeof entry.priority === "number" && Number.isFinite(entry.priority)) rule.priority = entry.priority;
    if (entry.builtin === true) rule.builtin = true;
    if (entry.args && typeof entry.args === "object" && !Array.isArray(entry.args)) {
      const args = {};
      for (const [key, value] of Object.entries(entry.args)) {
        if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
          args[key] = value;
        }
      }
      if (Object.keys(args).length > 0) rule.args = args;
    }
    result.push(rule);
  }
  return result;
}

/** Mirror of permissionRules.ts restoreBuiltinRules. */
function restoreBuiltinRules(rules, { removedBuiltinIds } = {}) {
  const result = [...rules];
  const byId = new Set(rules.map((rule) => rule.id));
  const removed = new Set(removedBuiltinIds ?? []);
  for (const builtin of BUILTIN_DENY_RULES) {
    if (!byId.has(builtin.id) && !removed.has(builtin.id)) result.push({ ...builtin });
  }
  return result;
}

/** Mirror of permissionRules.ts deleteBuiltinRule (injectable clock). */
function deleteBuiltinRule(rules, ruleId, { confirmed, reason, removedBuiltinIds, now = Date.now() }) {
  if (!confirmed) return { error: "not-confirmed" };
  const target = rules.find((rule) => rule.id === ruleId);
  if (!target || target.builtin !== true) return { error: "not-found" };
  return {
    rules: rules.filter((rule) => rule.id !== ruleId),
    removedBuiltinIds: [...new Set([...(removedBuiltinIds ?? []), ruleId])],
    auditRecord: {
      ruleId,
      action: "builtin-deny-removed",
      removedRule: { ...target, builtin: false },
      ...(reason ? { reason } : {}),
      at: now,
    },
  };
}

function createPolicyRulesStore({ root, auditLog, clock = Date.now }) {
  const policyDir = path.join(root, "policy");
  const file = path.join(policyDir, RULES_FILE_NAME);

  async function persist(rules, removedBuiltins) {
    await enqueueForDirectory(policyDir, () => writeJsonAtomic(file, {
      v: RULES_FILE_VERSION,
      rules,
      removedBuiltins,
    }));
  }

  /**
   * Reads + sanitizes + restores builtins. A missing or corrupt file is
   * treated as the shipped default set; whenever the in-memory result
   * differs from what was on disk (first load, corruption, lost builtin),
   * the repaired set is persisted so the file materializes.
   */
  async function load() {
    const raw = await readJsonFile(file).catch(() => undefined);
    const removedBuiltins = Array.isArray(raw?.removedBuiltins)
      ? [...new Set(raw.removedBuiltins.filter((id) => typeof id === "string"))]
      : [];
    const sanitized = sanitizePermissionRules(raw?.rules);
    const rules = restoreBuiltinRules(sanitized, { removedBuiltinIds: removedBuiltins });

    const hadFile = raw && typeof raw === "object" && Array.isArray(raw.rules);
    const restored = rules.length !== sanitized.length;
    if (!hadFile || restored) await persist(rules, removedBuiltins);
    return { rules, removedBuiltins };
  }

  /** Human save (settings UI). Sanitize + restore run on every write. */
  async function save(rules, { removedBuiltins = [] } = {}) {
    const sanitized = sanitizePermissionRules(rules);
    const restored = restoreBuiltinRules(sanitized, { removedBuiltinIds: removedBuiltins });
    await persist(restored, removedBuiltins);
    return { rules: restored, removedBuiltins };
  }

  /**
   * Confirmed builtin deletion: tombstones the id, persists, and writes the
   * audit record. Returns `{error}` shapes unchanged from deleteBuiltinRule.
   */
  async function deleteBuiltin({ ruleId, confirmed, reason }) {
    const current = await load();
    const result = deleteBuiltinRule(current.rules, ruleId, {
      confirmed,
      reason,
      removedBuiltinIds: current.removedBuiltins,
      now: clock(),
    });
    if (result.error) return result;

    await persist(result.rules, result.removedBuiltinIds);
    if (auditLog) {
      const at = result.auditRecord.at;
      await auditLog.append("system", [{
        id: `policy_builtin_removed_${at}`,
        chatSessionId: "system",
        seq: -1,
        at,
        kind: "policy-change",
        ...result.auditRecord,
      }]);
    }
    return result;
  }

  return { load, save, deleteBuiltin, file, policyDir };
}

module.exports = {
  createPolicyRulesStore,
  sanitizePermissionRules,
  restoreBuiltinRules,
  deleteBuiltinRule,
  createRuleId,
  BUILTIN_DENY_RULES,
  RULES_FILE_VERSION,
};
