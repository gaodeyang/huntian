"use strict";

// Scope key derivation (docs/huntian/spec.md §11 `memory/scopeKey.test.ts`):
// IPv6 normalisation, and `1.2.3.4` vs `1:2:3:4` never collide.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  normalizeIp,
  scopeFromIp,
  scopeFromHostId,
  deriveScope,
  isScopeKey,
} = require("./scopeKey.cjs");

test("normalizeIp applies the canonicalisation table in order", () => {
  assert.equal(normalizeIp("  10.0.0.1  "), "10.0.0.1");           // 1. trim
  assert.equal(normalizeIp("fe80::1%eth0"), "fe80::1");            // 2. zone id
  assert.equal(normalizeIp("fe80::1%3"), "fe80::1");
  assert.equal(normalizeIp("::ffff:10.0.0.1"), "10.0.0.1");        // 3. mapped prefix
  assert.equal(normalizeIp("FE80::1"), "fe80::1");                 // 4. lowercase
  assert.equal(normalizeIp("2001:0db8:0000::0001"), "2001:db8::1"); // 5. RFC 5952
  assert.equal(normalizeIp("010.001.001.001"), "10.1.1.1");        // IPv4 leading zeros
});

test("normalizeIp compresses per RFC 5952: longest run wins, leftmost on a tie", () => {
  assert.equal(normalizeIp("2001:db8:0:0:0:0:0:1"), "2001:db8::1");
  assert.equal(normalizeIp("2001:0:0:1:0:0:0:1"), "2001:0:0:1::1");
  assert.equal(normalizeIp("1:0:0:2:0:0:3:4"), "1::2:0:0:3:4");
  // A single zero group is never compressed.
  assert.equal(normalizeIp("2001:db8:0:1:1:1:1:1"), "2001:db8:0:1:1:1:1:1");
  assert.equal(normalizeIp("0:0:0:0:0:0:0:0"), "::");
  assert.equal(normalizeIp("0:0:0:0:0:0:0:1"), "::1");
});

test("normalizeIp rejects non-addresses and malformed IPv6", () => {
  assert.equal(normalizeIp(""), null);
  assert.equal(normalizeIp(null), null);
  assert.equal(normalizeIp("not-an-ip"), null);
  assert.equal(normalizeIp("1:2:3:4"), null, "four groups without :: is not IPv6");
  assert.equal(normalizeIp("1::2::3"), null, "double :: twice");
  assert.equal(normalizeIp("2001:db8::g"), null, "non-hex group");
  assert.equal(normalizeIp("10.0.0.256"), null);
  assert.equal(normalizeIp("1:2:3:4:5:6:7:8:9"), null, "too many groups");
});

test("an embedded IPv4 tail normalizes to pure hex groups", () => {
  assert.equal(normalizeIp("64:ff9b::1.2.3.4"), "64:ff9b::102:304");
  assert.equal(normalizeIp("::1.2.3.4"), "::102:304");
  // The ::ffff: mapped range is still unwrapped to plain IPv4 first.
  assert.equal(normalizeIp("::ffff:1.2.3.4"), "1.2.3.4");
});

test("scope keys encode reversibly and 1.2.3.4 vs 1:2:3:4 do not collide", () => {
  const v4 = scopeFromIp("1.2.3.4");
  assert.deepEqual(v4, { kind: "ip4", canonical: "1.2.3.4", scopeKey: "ip4_1_2_3_4" });
  const v6 = scopeFromIp("1:2:3:4::");
  assert.deepEqual(v6, { kind: "ip6", canonical: "1:2:3:4::", scopeKey: "ip6_1_2_3_4__" });
  assert.notEqual(v4.scopeKey, v6.scopeKey);
  assert.equal(scopeFromIp("2001:db8::1").scopeKey, "ip6_2001_db8__1");
  assert.equal(scopeFromIp("::ffff:10.0.0.1").scopeKey, "ip4_10_0_0_1");
  assert.equal(scopeFromIp("nope"), null);
  assert.equal(isScopeKey("ip4_10_0_0_1"), true);
  assert.equal(isScopeKey("ip6_2001_db8__1"), true);
  assert.equal(isScopeKey("memory"), false);
});

test("the host fallback sanitizes arbitrary ids into a safe directory name", () => {
  assert.deepEqual(scopeFromHostId("h_7f3a91c2"), { kind: "host", canonical: "h_7f3a91c2", scopeKey: "host_h_7f3a91c2" });
  const dirty = scopeFromHostId("../../etc/passwd");
  assert.equal(dirty.scopeKey.startsWith("host_"), true);
  assert.equal(/[\\/]/u.test(dirty.scopeKey), false);
  assert.equal(dirty.scopeKey.includes(".."), false);
  assert.equal(scopeFromHostId("").scopeKey, "host_unknown");
  assert.equal(scopeFromHostId("x".repeat(200)).scopeKey.length <= 69, true);
});

test("deriveScope prefers the IP and falls back to the host id", () => {
  assert.equal(deriveScope({ serverIp: "10.0.0.1", hostId: "h_1" }).scopeKey, "ip4_10_0_0_1");
  assert.equal(deriveScope({ serverIp: undefined, hostId: "h_1" }).scopeKey, "host_h_1");
  assert.equal(deriveScope({ serverIp: "garbage", hostId: "h_1" }).scopeKey, "host_h_1");
});
