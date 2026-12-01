"use strict";

// Memory store (docs/huntian/spec.md §11 `memory/memoryStore.test.ts`):
// entry file + frontmatter round-trip; MEMORY.md regenerated from entries
// (corrupt index rebuilt by scan); 24 h content-hash dedup; supersedes chain;
// in-place update bumps rev and appends history.ndjson; index_full refusal at
// the budget; a still-secret value is rejected; atomic index.json write.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  createMemoryStore,
  parseEntryFile,
  serializeEntryFile,
  normalizeEntry,
  contentHash,
  ulid,
  slugFromDescription,
  KINDS,
} = require("./memoryStore.cjs");
const { scopeFromIp, scopeFromHostId } = require("./scopeKey.cjs");
const { mergeSettings } = require("./settings.cjs");

const T0 = Date.UTC(2026, 10, 1);
const HOUR = 3_600_000;
const DAY = 86_400_000;

async function makeStore({ settings } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-mem-"));
  let now = T0;
  let currentSettings = settings ?? undefined;
  const store = createMemoryStore({
    root,
    clock: () => now,
    getSettings: async () => mergeSettings(currentSettings),
  });
  return {
    store,
    root,
    memoryDir: path.join(root, "memory"),
    advance: (ms) => { now += ms; },
    setNow: (value) => { now = value; },
    now: () => now,
    setSettings: (value) => { currentSettings = value; },
  };
}

function hostScope(ip, overrides = {}) {
  const scope = scopeFromIp(ip);
  return { ...scope, serverIp: ip, source: "ssh-connection", resolvedAt: T0, ...overrides };
}

function proposal(overrides = {}) {
  return {
    kind: "procedure",
    description: "restart web with systemctl",
    body: "Use `systemctl restart web`, never nginx reload.",
    confidence: 0.8,
    source: { agentId: "huntian", chatSessionId: "cs_1", turnId: "tn_1" },
    ...overrides,
  };
}

async function readHistory(dir) {
  try {
    const text = await fs.readFile(path.join(dir, "history.ndjson"), "utf8");
    return text.trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

async function listMemoryFiles(dir) {
  try {
    return (await fs.readdir(path.join(dir, "memories"))).sort();
  } catch (error) {
    if (error.code === "ENOENT") return [];
    throw error;
  }
}

// ---------------------------------------------------------------------------

test("ULID is 26 chars, time-sortable; slug sanitizes descriptions", () => {
  const a = ulid(T0);
  const b = ulid(T0 + 1000);
  assert.equal(a.length, 26);
  assert.match(a, /^[0-9A-HJKMNP-TV-Z]{26}$/u);
  assert.ok(a < b, "ULIDs sort by creation time");
  assert.equal(slugFromDescription("Restart web with systemctl!"), "restart-web-with");
  assert.equal(slugFromDescription("重启 web 服务的方式"), "web");
  assert.equal(slugFromDescription("纯中文描述"), "");
  assert.deepEqual(KINDS, ["fact", "procedure", "preference", "feedback"]);
});

test("frontmatter round-trip: serialize -> parse -> normalize preserves every field", () => {
  const entry = normalizeEntry({
    id: "mem_01JQ7X3K9Z2M4N6P8R0S2T4V6X",
    v: 1,
    kind: "procedure",
    description: 'restart web: use "systemctl", not reload',
    confidence: 0.82,
    pinned: true,
    rev: 2,
    supersedes: "mem_01JQ7X2ZZZ8Y0A2B4C6D8E0F2G",
    tags: { hostIds: ["h_1"], hostnames: ["web01.internal"], capabilityIds: ["terminal.execute"] },
    source: { agentId: "huntian", chatSessionId: "cs_9", turnId: "tn_4", at: 1764100000000 },
    hits: 3,
    lastHitAt: 1764150000000,
    expiresAt: null,
  }, "body line one\nbody line two", "mem_x.md");

  const text = serializeEntryFile(entry);
  assert.ok(text.startsWith("---\n"), "frontmatter fence");
  assert.ok(text.includes('description: "restart web: use \\"systemctl\\", not reload"'), "special chars are quoted");

  const parsed = parseEntryFile(text);
  assert.ok(parsed);
  const round = normalizeEntry(parsed.frontmatter, parsed.body, "mem_x.md");
  assert.deepEqual(round, entry);
});

test("parseEntryFile handles the doc example shape, nulls and missing optionals", () => {
  const text = [
    "---",
    "id: mem_01JQ7X3K9Z2M4N6P8R0S2T4V6X",
    "v: 1",
    "kind: procedure",
    "description: 重启 web 服务的方式（systemctl，不是 nginx reload）",
    "confidence: 0.82",
    "pinned: false",
    "rev: 2",
    "supersedes: mem_01JQ7X2ZZZ8Y0A2B4C6D8E0F2G",
    "tags:",
    "  hostIds: [h_7f3a91c2]",
    "  hostnames: [web01.internal]",
    "  capabilityIds: [terminal.execute]",
    "source: { agentId: huntian, chatSessionId: cs_9f2b1a, turnId: tn_44, at: 1764100000000 }",
    "hits: 3",
    "lastHitAt: 1764150000000",
    "expiresAt: null",
    "---",
    "",
    "重启 web 服务用 `systemctl restart web`。",
    "",
  ].join("\n");
  const parsed = parseEntryFile(text);
  assert.ok(parsed);
  const entry = normalizeEntry(parsed.frontmatter, parsed.body, "f.md");
  assert.equal(entry.id, "mem_01JQ7X3K9Z2M4N6P8R0S2T4V6X");
  assert.equal(entry.kind, "procedure");
  assert.equal(entry.description, "重启 web 服务的方式（systemctl，不是 nginx reload）");
  assert.equal(entry.confidence, 0.82);
  assert.equal(entry.pinned, false);
  assert.equal(entry.rev, 2);
  assert.equal(entry.supersedes, "mem_01JQ7X2ZZZ8Y0A2B4C6D8E0F2G");
  assert.deepEqual(entry.tags.hostIds, ["h_7f3a91c2"]);
  assert.deepEqual(entry.tags.hostnames, ["web01.internal"]);
  assert.deepEqual(entry.tags.capabilityIds, ["terminal.execute"]);
  assert.deepEqual(entry.source, { agentId: "huntian", chatSessionId: "cs_9f2b1a", turnId: "tn_44", at: 1764100000000 });
  assert.equal(entry.hits, 3);
  assert.equal(entry.lastHitAt, 1764150000000);
  assert.equal(entry.expiresAt, null);
  assert.equal(entry.body, "重启 web 服务用 `systemctl restart web`。");
  assert.equal(parseEntryFile("no frontmatter here"), null);
});

test("propose writes the entry file, MEMORY.md and history; validation refusals leave no file", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.1", { hostname: "web01.internal" });

  const result = await store.propose({
    ...proposal(),
    scope,
    hostId: "h_1",
    hostLabel: "web01",
    tags: { hostIds: ["h_1"], hostnames: ["web01.internal"], capabilityIds: ["terminal.execute"] },
  });
  assert.equal(result.accepted, true);
  assert.match(result.id, /^mem_[0-9A-HJKMNP-TV-Z]{26}$/u);
  assert.equal(result.target, "ip4_10_0_0_1");

  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_1");
  const files = await listMemoryFiles(dir);
  assert.equal(files.length, 1);
  assert.match(files[0], /^mem_[0-9A-HJKMNP-TV-Z]{26}-restart-web-with\.md$/u);

  const memoryIndex = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.ok(memoryIndex.startsWith("# Memory index — 10.0.0.1 (web01.internal)\n"));
  assert.ok(memoryIndex.includes(`- [restart-web-with](memories/${files[0]}) — [procedure] restart web with systemctl (0.8)`));

  const meta = JSON.parse(await fs.readFile(path.join(dir, "meta.json"), "utf8"));
  assert.equal(meta.canonical, "10.0.0.1");
  assert.equal(meta.source, "ssh-connection");
  assert.deepEqual(meta.hostIds, ["h_1"]);
  assert.equal(meta.superseded, false);

  const history = await readHistory(dir);
  assert.equal(history.length, 1);
  assert.equal(history[0].op, "propose");
  assert.equal(history[0].actor, "agent");
  assert.equal(history[0].id, result.id);

  // Validation refusals: nothing lands on disk.
  const badKind = await store.propose({ ...proposal(), scope, kind: "opinion" });
  assert.deepEqual(badKind, { accepted: false, reason: "invalid_fields", message: badKind.message });
  const emptyBody = await store.propose({ ...proposal(), scope, body: "   " });
  assert.equal(emptyBody.reason, "invalid_fields");
  const longBody = await store.propose({ ...proposal(), scope, body: "x".repeat(501) });
  assert.equal(longBody.reason, "invalid_fields");
  const multiline = await store.propose({
    ...proposal(),
    scope,
    description: "two\nlines",
    body: "a body unique to the multiline proposal",
  });
  // a newline in the description is flattened to one line, so this is accepted
  assert.equal(multiline.accepted, true);
  const past = await store.propose({ ...proposal(), scope, expiresAt: T0 - 1, body: "another unique body" });
  assert.equal(past.reason, "invalid_fields");
  assert.equal((await listMemoryFiles(dir)).length, 2, "only the two accepted proposals wrote files");
});

test("24 h content-hash dedup: identical body in window is a no-op returning the existing id", async () => {
  const { store, root, advance } = await makeStore();
  const scope = hostScope("10.0.0.2");
  const first = await store.propose({ ...proposal(), scope });
  assert.equal(first.accepted, true);

  // Whitespace differences normalize away.
  const dup = await store.propose({
    ...proposal(),
    scope,
    description: "a different description",
    body: "  Use `systemctl   restart web`,\nnever nginx reload.  ",
  });
  assert.equal(dup.accepted, true);
  assert.equal(dup.deduped, true);
  assert.equal(dup.id, first.id);

  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_2");
  assert.equal((await listMemoryFiles(dir)).length, 1);
  assert.equal((await readHistory(dir)).length, 1, "a dedup no-op writes no history");

  // Outside the 24 h window the same body is a fresh entry.
  advance(25 * HOUR);
  const later = await store.propose({ ...proposal(), scope });
  assert.equal(later.accepted, true);
  assert.equal(later.deduped, undefined);
  assert.notEqual(later.id, first.id);
  assert.equal((await listMemoryFiles(dir)).length, 2);
});

test("supersedes chain: old entry stays on disk, leaves the index, hits freeze", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.3");
  const old = await store.propose({ ...proposal(), scope });
  const replacement = await store.propose({
    ...proposal(),
    scope,
    description: "restart web: v2",
    body: "Use systemctl restart web.socket; the unit changed.",
    supersedes: old.id,
  });
  assert.equal(replacement.accepted, true);

  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_3");
  assert.equal((await listMemoryFiles(dir)).length, 2, "the old file is kept");
  const memoryIndex = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.ok(!memoryIndex.includes(old.id), "superseded entry left the index");
  assert.ok(memoryIndex.includes(replacement.id.slice(0, 30)) || memoryIndex.includes("restart-web-v2"));

  const history = await readHistory(dir);
  assert.equal(history.at(-1).op, "supersede");
  assert.ok(history.at(-1).summary.includes(old.id));

  // Unknown supersede target is refused.
  const dangling = await store.propose({ ...proposal(), scope, body: "unique body xyz", supersedes: "mem_nope" });
  assert.equal(dangling.accepted, false);
  assert.equal(dangling.reason, "invalid_fields");

  // Recall by id still returns the superseded entry, flagged, hits frozen.
  const recalled = await store.recall({ id: old.id });
  assert.equal(recalled.entries.length, 1);
  assert.equal(recalled.entries[0].superseded, true);
  assert.equal(recalled.entries[0].hits, 0);
});

test("update rewrites in place, bumps rev, appends history.ndjson", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.4");
  const created = await store.propose({ ...proposal(), scope });
  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_4");

  const updated = await store.update({
    id: created.id,
    body: "Updated: use systemctl restart web --full.",
    confidence: 0.95,
    kind: "fact",
  });
  assert.equal(updated.accepted, true);
  assert.equal(updated.rev, 2);

  const files = await listMemoryFiles(dir);
  assert.equal(files.length, 1, "update does not create a second file");
  const parsed = parseEntryFile(await fs.readFile(path.join(dir, "memories", files[0]), "utf8"));
  const entry = normalizeEntry(parsed.frontmatter, parsed.body, files[0]);
  assert.equal(entry.rev, 2);
  assert.equal(entry.kind, "fact");
  assert.equal(entry.confidence, 0.95);
  assert.equal(entry.body, "Updated: use systemctl restart web --full.");
  assert.equal(entry.id, created.id);

  const memoryIndex = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.ok(memoryIndex.includes("[fact]"), "index regenerated with the new kind");

  const history = await readHistory(dir);
  assert.deepEqual(history.map((line) => line.op), ["propose", "update"]);
  assert.ok(history[1].summary.includes("rev 2"));

  const missing = await store.update({ id: "mem_doesnotexist", body: "x" });
  assert.equal(missing.reason, "unknown_entry");
});

test("index_full: a propose over the budget is refused and forces consolidation", async () => {
  const { store, root, setSettings } = await makeStore();
  const first = await store.propose({ ...proposal(), target: "user" });
  assert.equal(first.accepted, true);

  const userDir = path.join(root, "memory", "user");
  const memoryMd = await fs.readFile(path.join(userDir, "MEMORY.md"), "utf8");

  // Freeze the budget at exactly the current index size — the next line cannot fit.
  setSettings({ memory: { userIndexBudget: memoryMd.length } });
  const refused = await store.propose({
    ...proposal(),
    target: "user",
    description: "prefer cn replies",
    body: "Reply in Chinese unless asked otherwise.",
  });
  assert.equal(refused.accepted, false);
  assert.equal(refused.reason, "index_full");
  assert.match(refused.message, /Consolidate first/u);
  assert.equal((await listMemoryFiles(userDir)).length, 1, "refused propose wrote no entry file");

  // A pinned entry also counts against the budget: same refusal.
  const refusedPinned = await store.propose({ ...proposal(), target: "user", body: "pinned body xyz", pinned: true });
  assert.equal(refusedPinned.reason, "index_full");

  // After consolidation room (budget raised), the propose succeeds.
  setSettings({ memory: { userIndexBudget: 1375 } });
  const ok = await store.propose({
    ...proposal(),
    target: "user",
    description: "prefer cn replies",
    body: "Reply in Chinese unless asked otherwise.",
  });
  assert.equal(ok.accepted, true);
});

test("secrets: redactable text is stored redacted; still-secret text is rejected", async () => {
  const { store, root } = await makeStore();
  const redacted = await store.propose({
    ...proposal(),
    target: "user",
    description: "deploy credentials location",
    body: "The deploy password=hunter2 lives in the env file.",
  });
  assert.equal(redacted.accepted, true);
  const userDir = path.join(root, "memory", "user");
  const files = await listMemoryFiles(userDir);
  const stored = parseEntryFile(await fs.readFile(path.join(userDir, "memories", files.at(-1)), "utf8"));
  assert.ok(stored.body.includes("password=[REDACTED]"));
  assert.ok(!stored.body.includes("hunter2"));

  const rejected = await store.propose({
    ...proposal(),
    target: "user",
    body: "Deploy with AWS key AKIAIOSFODNN7EXAMPLE every night.",
  });
  assert.equal(rejected.accepted, false);
  assert.equal(rejected.reason, "secret_detected");
  assert.equal((await listMemoryFiles(userDir)).length, 1, "rejected propose wrote nothing");

  const rejectedDescription = await store.propose({
    ...proposal(),
    target: "user",
    description: "key AKIAIOSFODNN7EXAMPLE rotation",
    body: "Rotate quarterly.",
  });
  assert.equal(rejectedDescription.reason, "secret_detected");
});

test("index.json is written atomically: valid JSON, routing maintained, no tmp leftovers", async () => {
  const { store, memoryDir } = await makeStore();
  const scope = hostScope("10.0.0.5", { hostname: "db01" });
  await store.bindHost({ hostId: "h_5", hostLabel: "db01", scope, hostname: "db01" });
  await store.propose({ ...proposal(), scope, hostId: "h_5" });
  await store.flushIndex();

  const index = JSON.parse(await fs.readFile(path.join(memoryDir, "index.json"), "utf8"));
  assert.equal(index.version, 1);
  assert.ok(index.updatedAt > 0);
  assert.equal(index.hosts.h_5.scopeKey, "ip4_10_0_0_5");
  assert.equal(index.hosts.h_5.serverIp, "10.0.0.5");
  assert.equal(index.hosts.h_5.source, "ssh-connection");
  assert.deepEqual(index.hosts.h_5.previousScopeKeys, []);
  assert.equal(index.scopes.ip4_10_0_0_5.canonical, "10.0.0.5");
  assert.deepEqual(index.scopes.ip4_10_0_0_5.hostnames, ["db01"]);
  assert.deepEqual(index.scopes.ip4_10_0_0_5.hostIds, ["h_5"]);
  assert.equal(index.scopes.ip4_10_0_0_5.entryCount, 1);
  assert.ok(index.scopes.ip4_10_0_0_5.lastWrittenAt > 0);

  const leftovers = (await fs.readdir(memoryDir)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "atomic write leaves no tmp files");
});

test("bindHost across a re-IP: previousScopeKeys keeps the old partition reachable", async () => {
  const { store, root, memoryDir } = await makeStore();
  const scopeA = hostScope("10.0.0.6", { hostname: "web01" });
  await store.bindHost({ hostId: "h_6", hostLabel: "web01", scope: scopeA, hostname: "web01" });
  const written = await store.propose({ ...proposal(), scope: scopeA, hostId: "h_6" });
  assert.equal(written.accepted, true);

  // DHCP hands out a new address; the same host binds a new scope.
  const scopeB = hostScope("10.0.0.7", { hostname: "web01" });
  await store.bindHost({ hostId: "h_6", hostLabel: "web01", scope: scopeB, hostname: "web01" });

  const index = JSON.parse(await fs.readFile(path.join(memoryDir, "index.json"), "utf8"));
  assert.equal(index.hosts.h_6.scopeKey, "ip4_10_0_0_7");
  assert.deepEqual(index.hosts.h_6.previousScopeKeys, ["ip4_10_0_0_6"]);

  const oldMeta = JSON.parse(await fs.readFile(
    path.join(root, "memory", "hosts", "ip4_10_0_0_6", "meta.json"), "utf8",
  ));
  assert.equal(oldMeta.superseded, true);
  assert.ok(oldMeta.supersededAt > 0);

  // Recall under the NEW ip still finds the OLD partition's entry via the
  // previousScopeKeys fallback (match 'previous').
  const recalled = await store.recall({ query: "systemctl", serverIp: "10.0.0.7" });
  assert.equal(recalled.entries.length, 1);
  assert.equal(recalled.entries[0].target, "ip4_10_0_0_6");
  assert.equal(recalled.entries[0].match, "previous");

  // The hostname alias registered on the old partition also keeps it reachable
  // (DNS rename survival): hostname -> scope A directly.
  const byHostname = await store.recall({ query: "systemctl", hostname: "web01" });
  assert.ok(byHostname.entries.length >= 1);
  assert.equal(byHostname.entries[0].target, "ip4_10_0_0_6");
});

test("recall ranks by the relevance score, respects topN and bumps hits", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.8", { hostname: "app01" });
  await store.bindHost({ hostId: "h_8", hostLabel: "app01", scope, hostname: "app01" });

  const hostEntry = await store.propose({
    ...proposal(),
    scope,
    hostId: "h_8",
    description: "nginx restart procedure",
    body: "restart nginx via systemctl on app01",
    tags: { hostIds: ["h_8"], hostnames: ["app01"] },
  });
  const userEntry = await store.propose({
    ...proposal(),
    target: "user",
    kind: "preference",
    description: "restart notifications",
    body: "Always announce before you restart anything.",
    confidence: 0.9,
  });
  const unrelated = await store.propose({
    ...proposal(),
    scope,
    hostId: "h_8",
    description: "log rotation",
    body: "logrotate runs at 3am daily",
  });

  const result = await store.recall({ query: "restart", serverIp: "10.0.0.8", hostname: "app01", hostId: "h_8" });
  const ids = result.entries.map((entry) => entry.id);
  assert.ok(ids.includes(hostEntry.id) && ids.includes(userEntry.id));
  assert.ok(!ids.includes(unrelated.id), "non-matching entry is filtered out");
  // ip-scope match (3.0) outranks the user partition (0.5) at equal other bonuses.
  assert.equal(ids[0], hostEntry.id);
  assert.ok(result.entries[0].score > result.entries[1].score);

  // topN truncation
  const one = await store.recall({ query: "restart", serverIp: "10.0.0.8", topN: 1 });
  assert.equal(one.entries.length, 1);

  // hits were bumped on the returned entries
  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_8");
  const files = await listMemoryFiles(dir);
  const hostFile = files.find((name) => name.includes("nginx-restart"));
  const parsed = normalizeEntry(...Object.values(parseEntryFile(await fs.readFile(path.join(dir, "memories", hostFile), "utf8"))).slice(0, 2), hostFile);
  assert.ok(parsed.hits >= 1);
  assert.ok(parsed.lastHitAt >= T0);

  // The user-partition hit was bumped too.
  const userList = await store.list("user");
  const recalledUser = userList[0].entries.find((entry) => entry.id === userEntry.id);
  assert.ok(recalledUser.hits >= 1);
});

test("readInjection returns the user index always and the host index for the target", async () => {
  const { store } = await makeStore();
  const scope = hostScope("10.0.0.9", { hostname: "cache01" });
  await store.bindHost({ hostId: "h_9", hostLabel: "cache01", scope, hostname: "cache01" });
  await store.propose({ ...proposal(), target: "user", body: "user-level preference body" });
  await store.propose({ ...proposal(), scope, hostId: "h_9", body: "host-level procedure body" });

  const injection = await store.readInjection({ serverIp: "10.0.0.9", hostname: "cache01", hostId: "h_9" });
  assert.equal(injection.user.heading, "user");
  assert.ok(injection.user.text.startsWith("# Memory index — user"));
  assert.ok(injection.user.text.includes("user-level preference body") === false, "index lines carry descriptions, not bodies");
  assert.ok(injection.user.text.includes("[procedure] restart web with systemctl"));
  assert.equal(injection.host.scopeKey, "ip4_10_0_0_9");
  assert.equal(injection.host.heading, "10.0.0.9 (cache01)");
  assert.ok(injection.host.text.includes("memories/mem_"));

  // Without a host target only the user block is returned.
  const userOnly = await store.readInjection({});
  assert.equal(userOnly.host, null);
});

test("MEMORY.md and index.json corruption is rebuilt by scanning memories/", async () => {
  const { store, root, memoryDir } = await makeStore();
  const scope = hostScope("10.0.0.10");
  const a = await store.propose({ ...proposal(), scope, hostId: "h_10" });
  const b = await store.propose({ ...proposal(), scope, hostId: "h_10", description: "log path", body: "app log at /var/log/app.log", kind: "fact" });
  await store.flushIndex();

  // Corrupt both derived files.
  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_10");
  await fs.writeFile(path.join(dir, "MEMORY.md"), "garbage garbage garbage", "utf8");
  await fs.writeFile(path.join(memoryDir, "index.json"), "{ not json", "utf8");

  // A fresh store hits the corrupt index.json and rebuilds from disk.
  const fresh = createMemoryStore({ root, clock: () => T0 + DAY });
  const index = await fresh.getIndex();
  assert.equal(index.scopes.ip4_10_0_0_10.canonical, "10.0.0.10");
  assert.equal(index.scopes.ip4_10_0_0_10.entryCount, 2);

  const rebuilt = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.ok(rebuilt.startsWith("# Memory index — 10.0.0.10"));
  assert.ok(rebuilt.includes(a.id.slice(0, 20)));
  assert.ok(rebuilt.includes("[fact] log path"));
  assert.ok(rebuilt.includes(b.id.slice(0, 20)));
  assert.ok(!rebuilt.includes("garbage"));

  const history = await readHistory(dir);
  assert.ok(history.some((line) => line.op === "index-rebuild"));
});

test("a deleted MEMORY.md is regenerated on the next read", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.11");
  await store.bindHost({ hostId: "h_11", hostLabel: "n", scope });
  await store.propose({ ...proposal(), scope });
  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_11");
  await fs.rm(path.join(dir, "MEMORY.md"));

  const injection = await store.readInjection({ serverIp: "10.0.0.11", hostId: "h_11" });
  assert.ok(injection.host.text.includes("restart-web-with"));
  const onDisk = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.ok(onDisk.includes("restart-web-with"));
  const history = await readHistory(dir);
  assert.ok(history.some((line) => line.op === "index-rebuild"));
});

test("prune: long-expired files are deleted, low-value never-hit entries are pruned, pinned survive", async () => {
  const { store, root, advance } = await makeStore();
  const scope = hostScope("10.0.0.12");

  const expiring = await store.propose({ ...proposal(), scope, description: "temp note", body: "temporary thing", expiresAt: T0 + DAY });
  const lowValue = await store.propose({ ...proposal(), scope, description: "meh", body: "low confidence note", confidence: 0.2 });
  const pinnedOld = await store.propose({ ...proposal(), scope, description: "pinned old", body: "pinned low confidence", confidence: 0.1, pinned: true });
  const good = await store.propose({ ...proposal(), scope, description: "good", body: "high confidence note", confidence: 0.9 });

  // 100 days later: expiring is long-expired (30 d grace passed), lowValue is
  // never-hit + confidence < 0.3 + older than 90 d.
  advance(100 * DAY);
  const result = await store.prune();
  const prunedIds = result.pruned.map((item) => item.id);
  assert.ok(prunedIds.includes(expiring.id), "long-expired entry pruned");
  assert.ok(prunedIds.includes(lowValue.id), "low-value entry pruned");
  assert.ok(!prunedIds.includes(pinnedOld.id), "pinned entries never auto-prune");
  assert.ok(!prunedIds.includes(good.id), "healthy entries survive");

  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_12");
  const remaining = await listMemoryFiles(dir);
  assert.equal(remaining.length, 2);
  const history = await readHistory(dir);
  assert.equal(history.filter((line) => line.op === "prune").length, 2);

  // Recently-expired entries leave the index but keep their file for 30 days.
  const recent = await store.propose({ ...proposal(), scope, description: "recent expiry", body: "expires soon", expiresAt: T0 + 100 * DAY + HOUR, confidence: 0.9 });
  advance(2 * HOUR); // now past expiresAt, but within the 30-day grace
  const afterPrune = await store.prune();
  assert.ok(!afterPrune.pruned.some((item) => item.id === recent.id), "inside the grace window the file stays");
  const memoryIndex = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.ok(!memoryIndex.includes("recent expiry"), "expired entry is out of the index");
  assert.ok((await listMemoryFiles(dir)).some((name) => name.startsWith(recent.id.slice(0, 12))));
});

test("remove is human-only deletion; clearPartition wipes a machine's memory", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.13");
  const a = await store.propose({ ...proposal(), scope, body: "entry one" });
  await store.propose({ ...proposal(), scope, description: "second", body: "entry two" });

  const removed = await store.remove({ id: a.id });
  assert.equal(removed.ok, true);
  const dir = path.join(root, "memory", "hosts", "ip4_10_0_0_13");
  assert.equal((await listMemoryFiles(dir)).length, 1);
  const history = await readHistory(dir);
  assert.equal(history.at(-1).op, "delete");
  assert.equal(history.at(-1).actor, "user");
  assert.equal((await store.remove({ id: "mem_ghost" })).reason, "unknown_entry");

  const cleared = await store.clearPartition("ip4_10_0_0_13");
  assert.equal(cleared.ok, true);
  assert.equal(cleared.removed, 1);
  assert.deepEqual(await listMemoryFiles(dir), []);
  const memoryIndex = await fs.readFile(path.join(dir, "MEMORY.md"), "utf8");
  assert.equal(memoryIndex, "# Memory index — 10.0.0.13\n");
});

test("list returns every partition with superseded/expired flags for the Settings UI", async () => {
  const { store } = await makeStore();
  const scope = hostScope("10.0.0.14");
  await store.propose({ ...proposal(), scope, body: "host body" });
  await store.propose({ ...proposal(), target: "user", body: "user body" });

  const all = await store.list();
  assert.equal(all.length, 2);
  const targets = all.map((partition) => partition.target).sort();
  assert.deepEqual(targets, ["ip4_10_0_0_14", "user"]);
  const hostPartition = all.find((partition) => partition.target === "ip4_10_0_0_14");
  assert.equal(hostPartition.entries.length, 1);
  assert.equal(hostPartition.entries[0].superseded, false);
  assert.equal(hostPartition.entries[0].body, "host body");
  assert.equal(hostPartition.meta.canonical, "10.0.0.14");

  const onlyUser = await store.list("user");
  assert.equal(onlyUser.length, 1);
  assert.equal(onlyUser[0].entries[0].body, "user body");
});

test("host-fallback partitions work without an IP; unbindHost drops aliases but keeps the scope", async () => {
  const { store, memoryDir } = await makeStore();
  const scope = { ...scopeFromHostId("h_local"), source: "host-fallback", resolvedAt: T0 };
  const created = await store.propose({ ...proposal(), scope, hostId: "h_local", body: "local shell quirk" });
  assert.equal(created.accepted, true);
  assert.equal(created.target, "host_h_local");

  await store.bindHost({ hostId: "h_local", hostLabel: "This Mac", scope });
  let index = JSON.parse(await fs.readFile(path.join(memoryDir, "index.json"), "utf8"));
  assert.deepEqual(index.scopes.host_h_local.hostIds, ["h_local"]);

  await store.unbindHost("h_local");
  index = JSON.parse(await fs.readFile(path.join(memoryDir, "index.json"), "utf8"));
  assert.equal(index.hosts.h_local, undefined);
  assert.ok(index.scopes.host_h_local, "the partition itself is kept");
});

test("contentHash normalizes whitespace and newlines", () => {
  assert.equal(contentHash("a  b\n\nc"), contentHash(" a b c "));
  assert.equal(contentHash("a b c\r\nd"), contentHash("a b c\nd"));
  assert.notEqual(contentHash("a b c"), contentHash("a b d"));
});

// ---------------------------------------------------------------------------
// Environment isolation (docs/huntian/spec.md §11, the environment axis)
// ---------------------------------------------------------------------------

test("one environment's machine memory is invisible to another", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.31", { hostname: "prod-web" });
  await store.bindHost({ hostId: "h_31", hostLabel: "prod-web", scope, hostname: "prod-web", environment: "prod" });

  const written = await store.propose({
    ...proposal(),
    scope: { ...scope, environment: "prod" },
    environment: "prod",
    hostId: "h_31",
    description: "prod deploy window",
    body: "prod deploys only on tuesday",
  });
  assert.equal(written.accepted, true);
  assert.equal(written.target, "prod@ip4_10_0_0_31");

  // The same machine, reached from another environment, sees nothing.
  const fromStaging = await store.recall({
    query: "prod deploy window",
    serverIp: "10.0.0.31",
    hostname: "prod-web",
    hostId: "h_31",
    environment: "staging",
  });
  assert.deepEqual(fromStaging.entries, []);

  // Its own environment sees it.
  const fromProd = await store.recall({
    query: "prod deploy window",
    serverIp: "10.0.0.31",
    hostname: "prod-web",
    hostId: "h_31",
    environment: "prod",
  });
  assert.equal(fromProd.entries.length, 1);
  assert.equal(fromProd.entries[0].id, written.id);

  // The partition lives under its environment, not under the bare scope key.
  const envDir = path.join(root, "memory", "groups", "prod", "hosts", "ip4_10_0_0_31");
  assert.equal((await listMemoryFiles(envDir)).length, 1);
  const legacyDir = path.join(root, "memory", "hosts", "ip4_10_0_0_31");
  assert.equal((await listMemoryFiles(legacyDir)).length, 0);
});

test("the user's own layer is readable from every environment", async () => {
  const { store } = await makeStore();
  const written = await store.propose({
    ...proposal(),
    target: "user",
    kind: "preference",
    description: "answer in chinese",
    body: "The user prefers Chinese answers.",
  });
  assert.equal(written.accepted, true);
  assert.equal(written.target, "user");

  for (const environment of ["prod", "staging", "ungrouped"]) {
    const found = await store.recall({ query: "answer in chinese", environment });
    assert.equal(found.entries.length, 1, `the user layer must be readable from ${environment}`);
    assert.equal(found.entries[0].id, written.id);
  }
});

test("an environment's shared layer is invisible to another environment", async () => {
  const { store, root } = await makeStore();
  const written = await store.propose({
    ...proposal(),
    target: "environment",
    environment: "prod",
    description: "prod deploy window",
    body: "prod deploys only on tuesday",
  });
  assert.equal(written.accepted, true);
  assert.equal(written.target, "prod@shared");

  const inProd = await store.recall({ query: "prod deploy window", environment: "prod" });
  assert.equal(inProd.entries.length, 1);
  assert.equal(inProd.entries[0].match, "environment");

  const inStaging = await store.recall({ query: "prod deploy window", environment: "staging" });
  assert.deepEqual(inStaging.entries, []);

  const sharedDir = path.join(root, "memory", "groups", "prod", "shared");
  assert.equal((await listMemoryFiles(sharedDir)).length, 1);
});

test("a partition written before the environment axis is claimed by the first environment that asks", async () => {
  const { store, root, memoryDir } = await makeStore();
  const scope = hostScope("10.0.0.41", { hostname: "legacy" });
  // Written with no environment at all: the legacy bare scope key.
  const written = await store.propose({
    ...proposal(),
    scope,
    hostId: "h_41",
    description: "legacy quirk",
    body: "the disk fills up on fridays",
  });
  assert.equal(written.accepted, true);
  assert.equal(written.target, "ip4_10_0_0_41");
  assert.equal((await listMemoryFiles(path.join(root, "memory", "hosts", "ip4_10_0_0_41"))).length, 1);

  // The first environment to reach that machine claims the history.
  const claimed = await store.recall({
    query: "legacy quirk",
    serverIp: "10.0.0.41",
    hostname: "legacy",
    hostId: "h_41",
    environment: "prod",
  });
  assert.equal(claimed.entries.length, 1);
  assert.equal(claimed.entries[0].id, written.id);
  assert.equal(claimed.entries[0].target, "prod@ip4_10_0_0_41");

  // The partition moved into the claiming environment.
  assert.equal((await listMemoryFiles(path.join(root, "memory", "hosts", "ip4_10_0_0_41"))).length, 0);
  assert.equal((await listMemoryFiles(path.join(root, "memory", "groups", "prod", "hosts", "ip4_10_0_0_41"))).length, 1);

  // A second environment reaches the same machine and starts empty.
  const other = await store.recall({
    query: "legacy quirk",
    serverIp: "10.0.0.41",
    hostname: "legacy",
    hostId: "h_41",
    environment: "staging",
  });
  assert.deepEqual(other.entries, []);

  const index = await store.getIndex();
  assert.equal(index.scopes.ip4_10_0_0_41, undefined, "the legacy scope key is gone from the index");
  assert.equal(index.scopes["prod@ip4_10_0_0_41"].environment, "prod");
  assert.equal(index.hosts["prod@h_41"].scopeKey, "prod@ip4_10_0_0_41");
});

test("an entry of another environment cannot be updated by id", async () => {
  const { store } = await makeStore();
  const scope = hostScope("10.0.0.51", { hostname: "prod-web" });
  await store.bindHost({ hostId: "h_51", hostLabel: "prod-web", scope, hostname: "prod-web", environment: "prod" });
  const written = await store.propose({
    ...proposal(),
    scope: { ...scope, environment: "prod" },
    environment: "prod",
    hostId: "h_51",
    description: "prod deploy window",
    body: "prod deploys only on tuesday",
  });
  assert.equal(written.accepted, true);

  // The id is known, but the caller belongs to another environment.
  const foreign = await store.update({
    id: written.id,
    environment: "staging",
    body: "staging may deploy any day",
  });
  assert.equal(foreign.accepted, false);
  assert.equal(foreign.reason, "invalid_scope");

  // The entry is untouched.
  const list = await store.list("prod@ip4_10_0_0_51");
  assert.equal(list[0].entries[0].body, "prod deploys only on tuesday");
});

test("recalling by id is confined to the layers the turn may read", async () => {
  const { store } = await makeStore();
  const scope = hostScope("10.0.0.61", { hostname: "prod-web" });
  await store.bindHost({ hostId: "h_61", hostLabel: "prod-web", scope, hostname: "prod-web", environment: "prod" });
  const written = await store.propose({
    ...proposal(),
    scope: { ...scope, environment: "prod" },
    environment: "prod",
    hostId: "h_61",
    description: "prod deploy window",
    body: "prod deploys only on tuesday",
  });
  assert.equal(written.accepted, true);

  const foreign = await store.recall({
    id: written.id,
    serverIp: "10.0.0.61",
    hostname: "prod-web",
    hostId: "h_61",
    environment: "staging",
  });
  assert.deepEqual(foreign.entries, []);
  assert.equal(foreign.reason, "unknown_entry");

  const own = await store.recall({
    id: written.id,
    serverIp: "10.0.0.61",
    hostname: "prod-web",
    hostId: "h_61",
    environment: "prod",
  });
  assert.equal(own.entries.length, 1);
  assert.equal(own.entries[0].id, written.id);
});

test("the injection carries the environment's own layer and no other's", async () => {
  const { store } = await makeStore();
  await store.propose({
    ...proposal(),
    target: "environment",
    environment: "prod",
    description: "prod deploy window",
    body: "prod deploys only on tuesday",
  });

  const inProd = await store.readInjection({ environment: "prod" });
  assert.ok(inProd.environment);
  assert.equal(inProd.environment.scopeKey, "prod@shared");
  assert.equal(inProd.environment.heading, "prod (shared)");

  const inStaging = await store.readInjection({ environment: "staging" });
  assert.equal(inStaging.environment, null, "an environment nobody wrote about has no shared layer");
});

test("the machines of no group are an environment of their own", async () => {
  const { store, root } = await makeStore();
  const scope = hostScope("10.0.0.71", { hostname: "orphan" });
  await store.bindHost({ hostId: "h_71", hostLabel: "orphan", scope, hostname: "orphan", environment: "" });
  const written = await store.propose({
    ...proposal(),
    scope: { ...scope, environment: "" },
    environment: "",
    hostId: "h_71",
    description: "orphan quirk",
    body: "the disk fills up on fridays",
  });
  assert.equal(written.accepted, true);
  assert.equal(written.target, "ungrouped@ip4_10_0_0_71");

  const found = await store.recall({
    query: "orphan quirk",
    serverIp: "10.0.0.71",
    hostname: "orphan",
    hostId: "h_71",
    environment: "",
  });
  assert.equal(found.entries.length, 1);
  assert.equal((await listMemoryFiles(path.join(root, "memory", "groups", "ungrouped", "hosts", "ip4_10_0_0_71"))).length, 1);
});

