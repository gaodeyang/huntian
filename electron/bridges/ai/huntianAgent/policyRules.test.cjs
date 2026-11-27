"use strict";

// policy/rules.json (huntianAgent.md §policy): builtin DENY restoration with
// tombstones, confirmed builtin deletion with an audit trail, sanitize parity
// with permissionRules.ts, and a drift guard that pins this CJS copy to the
// TypeScript BUILTIN_DENY_RULES source.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  createPolicyRulesStore,
  sanitizePermissionRules,
  restoreBuiltinRules,
  deleteBuiltinRule,
  BUILTIN_DENY_RULES,
  RULES_FILE_VERSION,
} = require("./policyRules.cjs");
const { createAuditLog } = require("./auditLog.cjs");

const T0 = Date.UTC(2026, 10, 27);

async function makeStore() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-policy-"));
  const auditLog = createAuditLog({ root });
  return { root, auditLog, store: createPolicyRulesStore({ root, auditLog, clock: () => T0 }) };
}

test("drift guard: the CJS builtins match permissionEngine.ts exactly", async () => {
  const tsPath = path.join(__dirname, "..", "..", "..", "..", "infrastructure", "ai", "harness", "policy", "permissionEngine.ts");
  const source = await fs.readFile(tsPath, "utf8");
  assert.equal(BUILTIN_DENY_RULES.length, 4);
  for (const rule of BUILTIN_DENY_RULES) {
    assert.ok(source.includes(`'${rule.id}'`), `id ${rule.id} present in TS source`);
    assert.ok(source.includes(rule.commandPattern) || source.includes(rule.commandPattern.replace(/\\/g, "\\\\")),
      `commandPattern for ${rule.id} present in TS source`);
    assert.equal(rule.behavior, "deny");
    assert.equal(rule.builtin, true);
    assert.ok(source.includes(rule.reason), `reason for ${rule.id} present in TS source`);
  }
});

test("drift guard: the rule fields both copies sanitize stay in sync", async () => {
  const tsPath = path.join(__dirname, "..", "..", "..", "..", "infrastructure", "ai", "harness", "policy", "permissionRules.ts");
  const source = await fs.readFile(tsPath, "utf8");
  for (const field of ["capabilityId", "target", "exceptHosts", "commandPattern", "chatSessionId", "reason", "priority", "builtin", "args"]) {
    assert.ok(source.includes(field), `${field} handled by the renderer sanitizer`);
  }
});

test("first load materializes rules.json with the shipped builtin set", async () => {
  const { store } = await makeStore();
  const { rules, removedBuiltins } = await store.load();
  assert.deepEqual(removedBuiltins, []);
  assert.deepEqual(rules.map((r) => r.id).sort(), BUILTIN_DENY_RULES.map((r) => r.id).sort());

  const onDisk = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.equal(onDisk.v, RULES_FILE_VERSION);
  assert.equal(onDisk.rules.length, 4);
  assert.deepEqual(onDisk.removedBuiltins, []);
});

test("a lost builtin is restored on load; a tombstoned one is not", async () => {
  const { store } = await makeStore();
  // Hand edit drops two builtins and tombstones one of them.
  await fs.mkdir(path.dirname(store.file), { recursive: true });
  await fs.writeFile(store.file, JSON.stringify({
    v: 1,
    rules: [
      { id: "builtin-destructive-fs", behavior: "deny", builtin: true, commandPattern: "rm -rf / *", reason: "Destructive filesystem op" },
      { id: "custom-ask", behavior: "ask", capabilityId: "terminal.execute", reason: "operator rule" },
    ],
    removedBuiltins: ["builtin-mkfs"],
  }), "utf8");

  const { rules, removedBuiltins } = await store.load();
  const ids = rules.map((r) => r.id);
  assert.ok(ids.includes("builtin-destructive-fs"));
  assert.ok(ids.includes("builtin-dd-device"), "accidentally lost builtin restored");
  assert.ok(ids.includes("builtin-fork-bomb"));
  assert.ok(!ids.includes("builtin-mkfs"), "tombstoned builtin stays gone");
  assert.ok(ids.includes("custom-ask"), "operator rule untouched");
  assert.deepEqual(removedBuiltins, ["builtin-mkfs"]);
});

test("a corrupt rules.json falls back to the shipped defaults", async () => {
  const { store } = await makeStore();
  await fs.mkdir(path.dirname(store.file), { recursive: true });
  await fs.writeFile(store.file, "{ not json", "utf8");
  const { rules } = await store.load();
  assert.equal(rules.length, 4);
  const onDisk = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.equal(onDisk.rules.length, 4, "repaired file persisted");
});

test("sanitizePermissionRules mirrors the renderer logic", () => {
  const input = [
    null,
    "junk",
    { behavior: "maybe" }, // invalid behavior dropped
    { behavior: "allow" }, // generated id
    { id: "x".repeat(80), behavior: "deny", reason: "r".repeat(300), priority: 3, builtin: true },
    { behavior: "ask", capabilityId: "  terminal.execute  ", args: { ok: "s", n: 1, b: true, skip: {}, arr: [1] } },
  ];
  const out = sanitizePermissionRules(input);
  assert.equal(out.length, 3);
  assert.match(out[0].id, /^rule_[0-9a-f]{16}$/u, "generated id");
  assert.equal(out[1].id.length, 64, "id truncated to 64");
  assert.equal(out[1].reason.length, 240, "reason truncated to 240");
  assert.equal(out[1].priority, 3);
  assert.equal(out[1].builtin, true);
  assert.equal(out[2].capabilityId, "terminal.execute", "trimmed");
  assert.deepEqual(out[2].args, { ok: "s", n: 1, b: true }, "primitives only");
  assert.equal(sanitizePermissionRules("not an array").length, 0);
});

test("sanitizePermissionRules preserves exceptHosts", () => {
  const out = sanitizePermissionRules([
    { behavior: "deny", target: "group:prod/web", exceptHosts: ["h1", "  ", 42, " h2 "] },
  ]);
  assert.deepEqual(out[0].exceptHosts, ["h1", "h2"]);
  const empty = sanitizePermissionRules([{ behavior: "deny", exceptHosts: [] }]);
  assert.equal("exceptHosts" in empty[0], false, "an empty list is dropped");
});

test("restoreBuiltinRules is pure and idempotent", () => {
  const once = restoreBuiltinRules([], {});
  assert.equal(once.length, 4);
  const twice = restoreBuiltinRules(once, {});
  assert.equal(twice.length, 4);
  assert.notEqual(once, twice, "returns a new array");
});

test("save sanitizes, restores and persists atomically", async () => {
  const { store } = await makeStore();
  const saved = await store.save([
    { behavior: "deny", capabilityId: "sftp.delete", target: "host:h_1", reason: "no deletions on h_1" },
    { behavior: "bogus" },
  ]);
  const ids = saved.rules.map((r) => r.id);
  assert.equal(saved.rules.length, 5, "1 operator rule + 4 restored builtins");
  assert.ok(ids.every((id) => typeof id === "string" && id));

  const onDisk = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.equal(onDisk.v, RULES_FILE_VERSION);
  assert.equal(onDisk.rules.length, 5);
  const leftovers = (await fs.readdir(path.dirname(store.file))).filter((n) => n.endsWith(".tmp"));
  assert.deepEqual(leftovers, []);
});

test("deleteBuiltin requires confirmation and audits the removal", async () => {
  const { store, auditLog } = await makeStore();
  await store.load();

  assert.deepEqual(await store.deleteBuiltin({ ruleId: "builtin-mkfs", confirmed: false }), { error: "not-confirmed" });
  assert.deepEqual(await store.deleteBuiltin({ ruleId: "not-a-rule", confirmed: true }), { error: "not-found" });
  // File still holds all 4 builtins after the refused attempts.
  let onDisk = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.equal(onDisk.rules.length, 4);

  const result = await store.deleteBuiltin({ ruleId: "builtin-mkfs", confirmed: true, reason: "trusted build host" });
  assert.equal(result.error, undefined);
  assert.deepEqual(result.removedBuiltinIds, ["builtin-mkfs"]);
  assert.equal(result.auditRecord.action, "builtin-deny-removed");
  assert.equal(result.auditRecord.removedRule.builtin, false, "snapshot demoted, never silent");
  assert.equal(result.auditRecord.reason, "trusted build host");
  assert.equal(result.auditRecord.at, T0);

  onDisk = JSON.parse(await fs.readFile(store.file, "utf8"));
  assert.equal(onDisk.rules.length, 3);
  assert.deepEqual(onDisk.removedBuiltins, ["builtin-mkfs"], "tombstone persisted");

  const records = await auditLog.read("system");
  const audit = records.find((r) => r.action === "builtin-deny-removed");
  assert.ok(audit, "deletion landed in the audit log");
  assert.equal(audit.kind, "policy-change");
  assert.equal(audit.ruleId, "builtin-mkfs");

  // And a later load does not resurrect it.
  const reloaded = await store.load();
  assert.ok(!reloaded.rules.some((r) => r.id === "builtin-mkfs"));
});

test("deleteBuiltinRule pure function rejects deleting non-builtin rules", () => {
  const rules = [{ id: "custom", behavior: "deny", capabilityId: "x" }];
  assert.deepEqual(deleteBuiltinRule(rules, "custom", { confirmed: true, now: T0 }), { error: "not-found" });
});
