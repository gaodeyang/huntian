"use strict";

// Recall ranking (huntianAgent.md §read-and-injection): the three-way scope
// lookup, the relevance score, and query matching.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  scoreEntry,
  matchesQuery,
  resolveScopeCandidates,
  rankEntries,
  tagOverlap,
  SCOPE_BONUS,
  KIND_BONUS,
} = require("./recall.cjs");
const { environmentSegment } = require("./memoryTarget.cjs");

const NOW = Date.UTC(2026, 10, 27);
const DAY = 86_400_000;

function entry(overrides = {}) {
  return {
    kind: "fact",
    description: "d",
    body: "b",
    confidence: 0.8,
    pinned: false,
    tags: {},
    source: { at: NOW - 5 * DAY },
    ...overrides,
  };
}

test("scoreEntry applies the documented bonus table", () => {
  const base = scoreEntry(entry(), { match: "user", now: NOW });
  // user 0.5 + fact 1.0 + 1.0*0.8 + 0.6*exp(-5/30)
  const expected = 0.5 + 1.0 + 0.8 + 0.6 * Math.exp(-5 / 30);
  assert.ok(Math.abs(base - expected) < 1e-9, `got ${base}, expected ${expected}`);

  assert.equal(SCOPE_BONUS.ip, 3.0);
  assert.equal(SCOPE_BONUS.hostname, 2.0);
  assert.equal(SCOPE_BONUS["host-id"], 1.0);
  assert.equal(SCOPE_BONUS.user, 0.5);
  assert.equal(KIND_BONUS.procedure, 1.5);
  assert.equal(KIND_BONUS.preference, 1.5);
  assert.equal(KIND_BONUS.feedback, 1.5);
  assert.equal(KIND_BONUS.fact, 1.0);
});

test("scope bonus ordering: ip > hostname > host-id > previous = user", () => {
  const e = entry();
  const ip = scoreEntry(e, { match: "ip", now: NOW });
  const hostname = scoreEntry(e, { match: "hostname", now: NOW });
  const hostId = scoreEntry(e, { match: "host-id", now: NOW });
  const previous = scoreEntry(e, { match: "previous", now: NOW });
  const user = scoreEntry(e, { match: "user", now: NOW });
  assert.ok(ip > hostname && hostname > hostId && hostId > previous);
  // 'previous' is half the host-id bonus (0.5) — it lands exactly on 'user'.
  assert.ok(Math.abs(previous - user) < 1e-9);
  assert.ok(Math.abs((hostId - previous) - 0.5) < 1e-9);
});

test("pinned, kind and confidence bonuses add up; penalties subtract", () => {
  const plain = scoreEntry(entry(), { match: "user", now: NOW });
  const pinned = scoreEntry(entry({ pinned: true }), { match: "user", now: NOW });
  assert.ok(Math.abs(pinned - plain - 2.0) < 1e-9);

  const procedure = scoreEntry(entry({ kind: "procedure" }), { match: "user", now: NOW });
  assert.ok(Math.abs(procedure - plain - 0.5) < 1e-9);

  const superseded = scoreEntry(entry({ superseded: true }), { match: "user", now: NOW });
  assert.ok(Math.abs(superseded - plain + 1.0) < 1e-9);

  const expired = scoreEntry(entry({ expiresAt: NOW - 1 }), { match: "user", now: NOW });
  assert.ok(Math.abs(expired - plain + 1.0) < 1e-9);

  const alive = scoreEntry(entry({ expiresAt: NOW + DAY }), { match: "user", now: NOW });
  assert.ok(Math.abs(alive - plain) < 1e-9, "a future expiresAt is not a penalty");
});

test("recency decays with a 30-day half-life exponent; missing timestamp scores zero recency", () => {
  const fresh = scoreEntry(entry({ source: { at: NOW } }), { match: "user", now: NOW });
  const stale = scoreEntry(entry({ source: { at: NOW - 90 * DAY } }), { match: "user", now: NOW });
  assert.ok(fresh - stale > 0);
  assert.ok(Math.abs((fresh - stale) - 0.6 * (1 - Math.exp(-3))) < 1e-9);

  const noTime = scoreEntry(entry({ source: {} }), { match: "user", now: NOW });
  const plain = scoreEntry(entry({ confidence: 0.8 }), { match: "user", now: NOW });
  // Without a timestamp the recency term is 0 but confidence still counts.
  assert.ok(Math.abs(noTime - (plain - 0.6 * Math.exp(-5 / 30))) < 1e-9);
});

test("confidence is clamped to [0,1] and junk values fall back to 0", () => {
  const high = scoreEntry(entry({ confidence: 5 }), { match: "user", now: NOW });
  const capped = scoreEntry(entry({ confidence: 1 }), { match: "user", now: NOW });
  assert.ok(Math.abs(high - capped) < 1e-9);
  const junk = scoreEntry(entry({ confidence: "abc" }), { match: "user", now: NOW });
  const zero = scoreEntry(entry({ confidence: 0 }), { match: "user", now: NOW });
  assert.ok(Math.abs(junk - zero) < 1e-9);
});

test("tagOverlap is the fraction of entry tags known to the turn context", () => {
  const e = entry({ tags: { hostIds: ["h_1"], hostnames: ["WEB01"], capabilityIds: ["terminal.execute"] } });
  const ctx = { hostIds: ["h_1"], hostnames: ["web01"], capabilityIds: [] };
  assert.ok(Math.abs(tagOverlap(e, ctx) - 2 / 3) < 1e-9);
  assert.equal(tagOverlap(entry(), ctx), 0, "untagged entries score 0");
  assert.equal(tagOverlap(e, {}), 0, "empty context scores 0");
  const scored = scoreEntry(e, { match: "host-id", now: NOW, context: ctx });
  const unscored = scoreEntry(e, { match: "host-id", now: NOW });
  assert.ok(Math.abs(scored - unscored - 0.8 * (2 / 3)) < 1e-9);
});

test("matchesQuery is a case-insensitive token match over description + body", () => {
  const e = entry({ description: "Restart nginx after deploys", body: "systemctl restart nginx" });
  assert.equal(matchesQuery(e, "nginx"), true);
  assert.equal(matchesQuery(e, "NGINX"), true);
  assert.equal(matchesQuery(e, "restart deploys"), true, "any term matches");
  assert.equal(matchesQuery(e, "apache"), false);
  assert.equal(matchesQuery(e, ""), true, "empty query matches everything");
  assert.equal(matchesQuery(e, undefined), true);
  assert.equal(matchesQuery(e, "a"), true, "single-char query has no terms -> matches all");
});

test("matchesQuery treats a whole CJK query as one term", () => {
  const e = entry({ description: "部署后重启 nginx 的流程", body: "" });
  assert.equal(matchesQuery(e, "重启"), true);
  assert.equal(matchesQuery(e, "部署后重启"), true);
  assert.equal(matchesQuery(e, "数据库"), false);
});

test("resolveScopeCandidates walks ip -> hostname -> host-id -> previous, deduped", () => {
  const index = {
    scopes: {
      ip4_10_0_0_1: { kind: "ip4", canonical: "10.0.0.1", hostnames: ["web01"], hostIds: ["h_1"] },
      ip4_10_0_0_9: { kind: "ip4", canonical: "10.0.0.9", hostnames: ["db01"], hostIds: ["h_2"] },
      host_h_1: { kind: "host", canonical: "h_1", hostnames: [], hostIds: ["h_1"] },
    },
    hosts: {
      h_1: {
        hostLabel: "web01",
        scopeKey: "ip4_10_0_0_1",
        serverIp: "10.0.0.1",
        previousScopeKeys: ["ip4_10_0_0_5"],
      },
    },
  };
  // The previous partition is not (yet) in scopes -> it cannot be pushed.
  const withPreviousMissing = resolveScopeCandidates(index, { serverIp: "10.0.0.1", hostname: "web01", hostId: "h_1" });
  assert.deepEqual(withPreviousMissing.map((c) => c.scopeKey), ["ip4_10_0_0_1", "host_h_1"]);
  assert.deepEqual(withPreviousMissing.map((c) => c.match), ["ip", "host-id"]);

  // The stale DHCP partition lists no host ids — it is reachable only through
  // the host record's previousScopeKeys.
  index.scopes.ip4_10_0_0_5 = { kind: "ip4", canonical: "10.0.0.5", hostnames: [], hostIds: [] };
  const full = resolveScopeCandidates(index, { serverIp: "10.0.0.1", hostname: "web01", hostId: "h_1" });
  assert.deepEqual(full, [
    { scopeKey: "ip4_10_0_0_1", match: "ip" },
    { scopeKey: "host_h_1", match: "host-id" },
    { scopeKey: "ip4_10_0_0_5", match: "previous" },
  ]);
});

test("resolveScopeCandidates normalizes the IP and matches unknown hosts by hostname only", () => {
  const index = {
    scopes: {
      ip6_2001_db8__1: { kind: "ip6", canonical: "2001:db8::1", hostnames: ["APP01"], hostIds: [] },
    },
    hosts: {},
  };
  const viaIp = resolveScopeCandidates(index, { serverIp: "2001:0db8:0000::0001" });
  assert.deepEqual(viaIp, [{ scopeKey: "ip6_2001_db8__1", match: "ip" }]);
  const viaHostname = resolveScopeCandidates(index, { hostname: "app01" });
  assert.deepEqual(viaHostname, [{ scopeKey: "ip6_2001_db8__1", match: "hostname" }]);
  assert.deepEqual(resolveScopeCandidates(index, {}), []);
  assert.deepEqual(resolveScopeCandidates(undefined, { serverIp: "10.0.0.1" }), []);
});

test("resolveScopeCandidates finds scopes through hosts records when scopes lack canonical", () => {
  const index = {
    scopes: { ip4_10_0_0_2: { kind: "ip4", hostnames: [], hostIds: [] } },
    hosts: {
      h_9: { scopeKey: "ip4_10_0_0_2", serverIp: "10.0.0.2" },
    },
  };
  const byRecordIp = resolveScopeCandidates(index, { serverIp: "10.0.0.2" });
  assert.deepEqual(byRecordIp, [{ scopeKey: "ip4_10_0_0_2", match: "ip" }]);
  const byHostId = resolveScopeCandidates(index, { hostId: "h_9" });
  assert.deepEqual(byHostId, [{ scopeKey: "ip4_10_0_0_2", match: "host-id" }]);
});

test("rankEntries sorts by score desc, then newest first on ties", () => {
  const a = { score: 5, entry: entry({ source: { at: NOW - 10 * DAY } }) };
  const b = { score: 5, entry: entry({ source: { at: NOW - DAY } }) };
  const c = { score: 9, entry: entry({ source: { at: NOW - 100 * DAY } }) };
  const ranked = rankEntries([a, b, c]);
  assert.deepEqual(ranked, [c, b, a]);
  // Input is not mutated.
  assert.deepEqual([a, b, c].map((x) => x.score), [5, 5, 9]);
});

test("the environment filter keeps one environment's scopes out of another's turn", () => {
  const index = {
    scopes: {
      "prod@ip4_10_0_0_1": { kind: "ip4", canonical: "10.0.0.1", environment: "prod", hostnames: ["web01"], hostIds: ["h_1"] },
      "staging@ip4_10_0_0_1": { kind: "ip4", canonical: "10.0.0.1", environment: "staging", hostnames: ["web01"], hostIds: ["h_1"] },
      "prod@shared": { kind: "shared", canonical: "prod", environment: "prod", hostnames: [], hostIds: [] },
      ip4_10_0_0_5: { kind: "ip4", canonical: "10.0.0.5", environment: null, hostnames: [], hostIds: [] },
    },
    hosts: {
      "prod@h_1": { hostLabel: "web01", scopeKey: "prod@ip4_10_0_0_1", serverIp: "10.0.0.1", previousScopeKeys: [] },
      "staging@h_1": { hostLabel: "web01", scopeKey: "staging@ip4_10_0_0_1", serverIp: "10.0.0.1", previousScopeKeys: [] },
    },
  };

  const inProd = resolveScopeCandidates(index, { serverIp: "10.0.0.1", hostname: "web01", hostId: "h_1", environment: "prod" });
  assert.deepEqual(inProd.map((candidate) => candidate.scopeKey), ["prod@ip4_10_0_0_1"]);

  const inStaging = resolveScopeCandidates(index, { serverIp: "10.0.0.1", hostname: "web01", hostId: "h_1", environment: "staging" });
  assert.deepEqual(inStaging.map((candidate) => candidate.scopeKey), ["staging@ip4_10_0_0_1"]);

  // Without an environment the turn sees every partition of that machine.
  const unfiltered = resolveScopeCandidates(index, { serverIp: "10.0.0.1", hostname: "web01", hostId: "h_1" });
  assert.deepEqual(
    unfiltered.map((candidate) => candidate.scopeKey).sort(),
    ["prod@ip4_10_0_0_1", "staging@ip4_10_0_0_1"],
  );
});

test("an unowned partition is admitted only when a claim is possible", () => {
  const index = {
    scopes: {
      ip4_10_0_0_5: { kind: "ip4", canonical: "10.0.0.5", environment: null, hostnames: ["old"], hostIds: ["h_5"] },
      "prod@ip4_10_0_0_5": { kind: "ip4", canonical: "10.0.0.5", environment: "prod", hostnames: ["old"], hostIds: ["h_5"] },
    },
    hosts: {},
  };

  // prod's partition belongs to prod: staging may not have it, claim or not.
  const foreign = resolveScopeCandidates(index, { hostname: "old", environment: "staging", allowUnowned: true });
  assert.deepEqual(foreign.map((candidate) => candidate.scopeKey), ["ip4_10_0_0_5"]);

  // The legacy partition has no owner yet: whichever environment asks first
  // may claim it, and both the unowned and the owned one are candidates.
  const claimable = resolveScopeCandidates(index, { hostname: "old", environment: "prod", allowUnowned: true });
  assert.deepEqual(claimable.map((candidate) => candidate.scopeKey), ["ip4_10_0_0_5", "prod@ip4_10_0_0_5"]);

  // Without the claim the unowned partition stays out of the read.
  const read = resolveScopeCandidates(index, { hostname: "old", environment: "prod" });
  assert.deepEqual(read.map((candidate) => candidate.scopeKey), ["prod@ip4_10_0_0_5"]);
});

test("the host record is looked up per environment", () => {
  const index = {
    scopes: {
      "prod@ip4_10_0_0_2": { kind: "ip4", canonical: "10.0.0.2", environment: "prod", hostnames: [], hostIds: ["h_9"] },
      "staging@ip4_10_0_0_2": { kind: "ip4", canonical: "10.0.0.2", environment: "staging", hostnames: [], hostIds: ["h_9"] },
    },
    hosts: {
      "prod@h_9": { hostLabel: "db01", scopeKey: "prod@ip4_10_0_0_2", serverIp: "10.0.0.2", previousScopeKeys: [] },
      "staging@h_9": { hostLabel: "db01", scopeKey: "staging@ip4_10_0_0_2", serverIp: "10.0.0.2", previousScopeKeys: [] },
    },
  };

  const inProd = resolveScopeCandidates(index, { hostId: "h_9", environment: "prod" });
  assert.deepEqual(inProd.map((candidate) => candidate.scopeKey), ["prod@ip4_10_0_0_2"]);

  const inStaging = resolveScopeCandidates(index, { hostId: "h_9", environment: "staging" });
  assert.deepEqual(inStaging.map((candidate) => candidate.scopeKey), ["staging@ip4_10_0_0_2"]);
});

test("the environment filter reads the segment, not the raw name", () => {
  const segment = environmentSegment("生产");
  const index = {
    scopes: {
      [`${segment}@ip4_10_0_0_3`]: { kind: "ip4", canonical: "10.0.0.3", environment: segment, hostnames: [], hostIds: [] },
    },
    hosts: {},
  };
  // The environment travels as a name and is compared as its segment.
  const found = resolveScopeCandidates(index, { serverIp: "10.0.0.3", environment: "生产" });
  assert.deepEqual(found.map((candidate) => candidate.scopeKey), [`${segment}@ip4_10_0_0_3`]);
});
