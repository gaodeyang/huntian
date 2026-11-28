import assert from "node:assert/strict";
import test from "node:test";

import { inferIpv4Subnet } from "./ipSubnet.ts";

test("an IPv4 literal maps to its /24 network address", () => {
  assert.equal(inferIpv4Subnet("10.0.0.5"), "10.0.0.0/24");
  assert.equal(inferIpv4Subnet("192.168.1.254"), "192.168.1.0/24");
  assert.equal(inferIpv4Subnet("0.0.0.0"), "0.0.0.0/24");
  assert.equal(inferIpv4Subnet("255.255.255.255"), "255.255.255.0/24");
});

test("the prefix is honored, including prefixes that split an octet", () => {
  assert.equal(inferIpv4Subnet("172.16.42.9", 16), "172.16.0.0/16");
  assert.equal(inferIpv4Subnet("172.16.42.9", 12), "172.16.0.0/12");
  assert.equal(inferIpv4Subnet("10.0.0.130", 25), "10.0.0.128/25");
  assert.equal(inferIpv4Subnet("10.0.0.130", 30), "10.0.0.128/30");
  assert.equal(inferIpv4Subnet("10.0.0.5", 32), "10.0.0.5/32");
  assert.equal(inferIpv4Subnet("10.0.0.5", 8), "10.0.0.0/8");
  assert.equal(inferIpv4Subnet("10.0.0.5", 0), "0.0.0.0/0");
});

test("surrounding whitespace is trimmed", () => {
  assert.equal(inferIpv4Subnet("  10.0.0.5  "), "10.0.0.0/24");
});

test("anything that is not an IPv4 literal returns null rather than a guess", () => {
  assert.equal(inferIpv4Subnet("2001:db8::1"), null);
  assert.equal(inferIpv4Subnet("::1"), null);
  assert.equal(inferIpv4Subnet("web-01.example.com"), null);
  assert.equal(inferIpv4Subnet("localhost"), null);
  assert.equal(inferIpv4Subnet("10.0.0.1:22"), null);
  assert.equal(inferIpv4Subnet("10.0.0"), null);
  assert.equal(inferIpv4Subnet("10.0.0.1.2"), null);
  assert.equal(inferIpv4Subnet("256.0.0.1"), null);
  assert.equal(inferIpv4Subnet("10.0.0.-1"), null);
  assert.equal(inferIpv4Subnet(""), null);
  assert.equal(inferIpv4Subnet("   "), null);
  assert.equal(inferIpv4Subnet(undefined), null);
  assert.equal(inferIpv4Subnet(null), null);
});

test("an octet with a leading zero returns null because it is ambiguous", () => {
  // Some parsers read 010 as octal 8. Relating 010.0.0.9 to 10.0.0.0/24 would
  // be a guess, and a wrong subnet is worse than no subnet.
  assert.equal(inferIpv4Subnet("010.0.0.1"), null);
  assert.equal(inferIpv4Subnet("10.0.0.01"), null);
  assert.equal(inferIpv4Subnet("10.00.0.1"), null);
});

test("an unusable prefix returns null", () => {
  assert.equal(inferIpv4Subnet("10.0.0.1", 33), null);
  assert.equal(inferIpv4Subnet("10.0.0.1", -1), null);
  assert.equal(inferIpv4Subnet("10.0.0.1", 24.5), null);
  assert.equal(inferIpv4Subnet("10.0.0.1", Number.NaN), null);
  assert.equal(inferIpv4Subnet("10.0.0.1", Number.POSITIVE_INFINITY), null);
});
