"use strict";

// IP acquisition (docs/huntian/spec.md §11 `memory/ipProbe.test.ts`): the
// socket IP is REFUSED when connOpts.sock is set; SSH_CONNECTION field 3 is
// parsed. Plus the trust order and the ResolvedScope shape.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  HOSTIP_PROBE_COMMAND,
  parseSshConnection,
  parseHostIpSegment,
  socketPeerAddress,
  resolveScope,
} = require("./ipProbe.cjs");

const NOW = Date.UTC(2026, 10, 27);

test("parseSshConnection takes field 3 — the server's own IP", () => {
  assert.equal(parseSshConnection("203.0.113.5 55241 10.0.0.1 22"), "10.0.0.1");
  assert.equal(parseSshConnection("203.0.113.5 55241 2001:0db8::1 22"), "2001:db8::1");
  assert.equal(parseSshConnection("  1.2.3.4 1 10.0.0.9 22  "), "10.0.0.9", "surrounding whitespace");
  assert.equal(parseSshConnection("1.2.3.4 5555"), null, "too few fields");
  assert.equal(parseSshConnection("1.2.3.4 5555 not-an-ip 22"), null, "field 3 is not an IP");
  assert.equal(parseSshConnection(""), null);
  assert.equal(parseSshConnection(undefined), null);
  assert.equal(parseSshConnection(42), null);
});

test("parseHostIpSegment finds the HOSTIP segment in stats and standalone output", () => {
  const stats = "CPU:4|HOST:web01|HOSTIP:203.0.113.5 55241 10.0.0.1 22|OS:linux|KERNEL:6.1|UPTIME:99|LOAD:0.1";
  assert.equal(parseHostIpSegment(stats), "10.0.0.1");
  assert.equal(parseHostIpSegment("HOSTIP:1.2.3.4 5 10.0.0.2 22\n"), "10.0.0.2", "standalone printf output");
  assert.equal(parseHostIpSegment("HOSTIP:\n"), null, "SSH_CONNECTION unset on the remote");
  assert.equal(parseHostIpSegment("CPU:4|HOST:web01"), null, "no segment");
  assert.equal(parseHostIpSegment(null), null);
});

test("the standalone probe command echoes the whole variable", () => {
  assert.ok(HOSTIP_PROBE_COMMAND.includes("HOSTIP:%s"));
  assert.ok(HOSTIP_PROBE_COMMAND.includes('"$SSH_CONNECTION"'));
});

test("socketPeerAddress is REFUSED when connOpts.sock is set (bastion peer)", () => {
  const conn = { _sock: { remoteAddress: "10.0.0.1" } };
  assert.equal(socketPeerAddress(conn, {}), "10.0.0.1");
  assert.equal(socketPeerAddress(conn, undefined), "10.0.0.1");
  assert.equal(socketPeerAddress(conn, { sock: {} }), null, "proxy/jump tunnel injects sock");
  assert.equal(socketPeerAddress(undefined, {}), null);
  assert.equal(socketPeerAddress({ _sock: {} }, {}), null);
  assert.equal(socketPeerAddress({ _sock: { remoteAddress: "::ffff:10.0.0.9" } }, {}), "10.0.0.9", "mapped prefix unwrapped");
});

test("resolveScope trust order: ssh-connection > socket-direct > host-fallback", () => {
  const conn = { _sock: { remoteAddress: "192.168.1.1" } };

  const viaSsh = resolveScope({
    hostId: "h_1",
    hostname: "web01",
    sshConnection: "203.0.113.5 55241 10.0.0.1 22",
    conn,
    connOpts: {},
    now: NOW,
  });
  assert.deepEqual(viaSsh, {
    scopeKey: "ip4_10_0_0_1",
    kind: "ip4",
    canonical: "10.0.0.1",
    serverIp: "10.0.0.1",
    hostname: "web01",
    source: "ssh-connection",
    resolvedAt: NOW,
  });

  // The stats-probe output works the same when the raw variable is unavailable.
  const viaStats = resolveScope({ hostId: "h_1", statsOutput: "HOST:web01|HOSTIP:1.2.3.4 5 10.0.0.7 22", now: NOW });
  assert.equal(viaStats.source, "ssh-connection");
  assert.equal(viaStats.scopeKey, "ip4_10_0_0_7");

  const viaSocket = resolveScope({ hostId: "h_1", conn, connOpts: {}, now: NOW });
  assert.deepEqual(viaSocket, {
    scopeKey: "ip4_192_168_1_1",
    kind: "ip4",
    canonical: "192.168.1.1",
    serverIp: "192.168.1.1",
    hostname: undefined,
    source: "socket-direct",
    resolvedAt: NOW,
  });
});

test("resolveScope refuses the socket peer behind a jump host and falls back to host id", () => {
  // The tunnel's peer is the BASTION (198.51.100.7) — it must never become
  // the scope key of the target machine.
  const bastionConn = { _sock: { remoteAddress: "198.51.100.7" } };
  const scope = resolveScope({
    hostId: "h_7f3a91c2",
    hostname: "internal-host",
    conn: bastionConn,
    connOpts: { sock: { /* jump tunnel duplex */ } },
    now: NOW,
  });
  assert.deepEqual(scope, {
    scopeKey: "host_h_7f3a91c2",
    kind: "host",
    canonical: "h_7f3a91c2",
    hostname: "internal-host",
    source: "host-fallback",
    resolvedAt: NOW,
  });
  assert.equal(scope.serverIp, undefined, "the fallback scope carries no IP");
});

test("resolveScope handles IPv6 servers and empty host ids", () => {
  const v6 = resolveScope({ hostId: "h_1", sshConnection: "2001:db8::5 1 2001:0DB8::9 22", now: NOW });
  assert.equal(v6.scopeKey, "ip6_2001_db8__9");
  assert.equal(v6.kind, "ip6");
  assert.equal(v6.source, "ssh-connection");

  const noHost = resolveScope({});
  assert.equal(noHost.scopeKey, "host_unknown");
  assert.equal(noHost.source, "host-fallback");
});
