import assert from "node:assert/strict";
import test from "node:test";

import type { Host, ProxyProfile } from "./models.ts";
import {
  buildFleetTopology,
  topologyGroupId,
  topologyHostId,
} from "./fleetTopology.ts";

const host = (id: string, overrides: Partial<Host> = {}): Host => ({
  id,
  label: id,
  hostname: `${id}.example.com`,
  port: 22,
  username: "root",
  protocol: "ssh",
  tags: [],
  os: "linux",
  ...overrides,
});

const build = (hosts: Host[], input: Partial<Parameters<typeof buildFleetTopology>[0]> = {}) =>
  buildFleetTopology({ hosts, customGroups: [], ...input });

const nodeById = (topology: ReturnType<typeof build>, id: string) =>
  topology.nodes.find((node) => node.id === id);

const edgesOf = (topology: ReturnType<typeof build>, kind: string) =>
  topology.edges.filter((edge) => edge.kind === kind);

test("an empty vault yields empty arrays instead of throwing", () => {
  assert.deepEqual(build([]), { nodes: [], edges: [], issues: [] });
});

test("a host's group becomes a container node with a contains edge", () => {
  const topology = build([host("web-01", { group: "prod" })]);

  assert.deepEqual(nodeById(topology, topologyGroupId("prod")), {
    id: "group:prod",
    kind: "group",
    label: "prod",
    groupPath: "prod",
  });
  assert.deepEqual(nodeById(topology, topologyHostId("web-01")), {
    id: "host:web-01",
    kind: "host",
    label: "web-01",
    hostId: "web-01",
    parentId: "group:prod",
    groupPath: "prod",
    address: "web-01.example.com",
  });
  assert.deepEqual(edgesOf(topology, "contains"), [
    { id: "contains:group:prod->host:web-01", kind: "contains", source: "group:prod", target: "host:web-01" },
  ]);
});

test("a nested group attaches the host to the deepest container only", () => {
  const topology = build([host("web-01", { group: "prod/web/eu" })]);

  // Nesting is carried by parentId, so there is no group-to-group contains edge
  // competing with it as a second source of truth.
  assert.equal(edgesOf(topology, "contains").length, 1);
  assert.deepEqual(nodeById(topology, "group:prod"), {
    id: "group:prod", kind: "group", label: "prod", groupPath: "prod",
  });
  assert.equal(nodeById(topology, "group:prod/web")?.parentId, "group:prod");
  assert.equal(nodeById(topology, "group:prod/web/eu")?.parentId, "group:prod/web");
  assert.equal(nodeById(topology, "host:web-01")?.parentId, "group:prod/web/eu");
});

test("a custom group with no hosts still appears as a container", () => {
  const topology = build([host("web-01", { group: "prod" })], { customGroups: ["staging"] });

  assert.ok(nodeById(topology, "group:staging"));
  assert.equal(edgesOf(topology, "contains").length, 1);
});

test("an ungrouped host is a root node with no contains edge", () => {
  const topology = build([host("lone")]);

  assert.equal(nodeById(topology, "host:lone")?.parentId, undefined);
  assert.deepEqual(edgesOf(topology, "contains"), []);
});

test("a degenerate group path does not lose the host", () => {
  // buildHostGroupTree creates no node for "/", so the host would vanish from a
  // tree walk. Deriving host nodes from the host list keeps it on the canvas.
  const topology = build([host("odd", { group: "/" })]);

  assert.equal(topology.nodes.filter((node) => node.kind === "host").length, 1);
  assert.equal(nodeById(topology, "host:odd")?.parentId, undefined);
});

test("a jump chain produces one jumps-through edge per hop, walking outward", () => {
  // hostIds is closest-to-client first: client -> j1 -> j2 -> target.
  const topology = build([
    host("j1"),
    host("j2"),
    host("target", { hostChain: { hostIds: ["j1", "j2"] } }),
  ]);

  assert.deepEqual(
    edgesOf(topology, "jumps-through").map((edge) => [edge.source, edge.target]),
    [["host:target", "host:j2"], ["host:j2", "host:j1"]],
  );
  assert.deepEqual(topology.issues, []);
});

test("a jump hop missing from the vault produces no edge and is reported", () => {
  const topology = build([host("target", { hostChain: { hostIds: ["gone"] } })]);

  assert.deepEqual(edgesOf(topology, "jumps-through"), []);
  assert.deepEqual(topology.issues, [{
    key: "target:gone:missing",
    hostId: "target",
    relatedId: "gone",
    kind: "jump-missing",
    message: 'Jump host "gone" was not found.',
  }]);
});

test("a hop beyond a missing one is not connected through thin air", () => {
  const topology = build([
    host("j1"),
    host("target", { hostChain: { hostIds: ["j1", "gone"] } }),
  ]);

  // chain reversed is [gone, j1]; the gone->j1 edge would dangle at "gone".
  assert.deepEqual(edgesOf(topology, "jumps-through"), []);
  assert.equal(topology.issues.length, 1);
});

test("a self-referencing jump produces no edge and is reported", () => {
  const topology = build([host("target", { hostChain: { hostIds: ["target"] } })]);

  assert.deepEqual(edgesOf(topology, "jumps-through"), []);
  assert.equal(topology.issues[0]?.kind, "jump-self");
});

test("a non-SSH jump host keeps its edge and is flagged", () => {
  // The vault really does say this route goes through a telnet box. Hiding the
  // edge would hide the misconfiguration; the issue is what surfaces it.
  const topology = build([
    host("j1", { protocol: "telnet" }),
    host("target", { hostChain: { hostIds: ["j1"] } }),
  ]);

  assert.equal(edgesOf(topology, "jumps-through").length, 1);
  assert.equal(topology.issues[0]?.kind, "jump-protocol");
});

test("hosts sharing a proxy endpoint share one proxy node", () => {
  const topology = build([
    host("web-01", { proxyConfig: { type: "socks5", host: "1.2.3.4", port: 1080 } }),
    host("web-02", { proxyConfig: { type: "socks5", host: "1.2.3.4", port: 1080 } }),
    host("db-01", { proxyConfig: { type: "http", host: "gw.local", port: 3128 } }),
  ]);

  assert.deepEqual(topology.nodes.filter((node) => node.kind === "proxy"), [
    { id: "proxy:socks5://1.2.3.4:1080", kind: "proxy", label: "socks5 1.2.3.4:1080" },
    { id: "proxy:http://gw.local:3128", kind: "proxy", label: "http gw.local:3128" },
  ]);
  assert.deepEqual(
    edgesOf(topology, "via-proxy").map((edge) => [edge.source, edge.target]),
    [
      ["host:web-01", "proxy:socks5://1.2.3.4:1080"],
      ["host:web-02", "proxy:socks5://1.2.3.4:1080"],
      ["host:db-01", "proxy:http://gw.local:3128"],
    ],
  );
});

test("a proxy is resolved through a profile reference", () => {
  const proxyProfiles: ProxyProfile[] = [{
    id: "office",
    label: "Office egress",
    config: { type: "http", host: "gw.local", port: 3128 },
    createdAt: 0,
  }];
  const topology = build([host("web-01", { proxyProfileId: "office" })], { proxyProfiles });

  assert.deepEqual(edgesOf(topology, "via-proxy").map((edge) => edge.target), [
    "proxy:http://gw.local:3128",
  ]);
});

test("a command proxy is labelled by its command", () => {
  const topology = build([host("web-01", {
    proxyConfig: { type: "command", host: "", port: 0, command: "nc -X 5 gw 1080 %h %p" },
  })]);

  assert.deepEqual(topology.nodes.filter((node) => node.kind === "proxy"), [
    { id: "proxy:command:nc -X 5 gw 1080 %h %p", kind: "proxy", label: "nc -X 5 gw 1080 %h %p" },
  ]);
});

test("an unusable proxy reference produces no node and no edge", () => {
  const topology = build([
    host("web-01", { proxyProfileId: "deleted-profile" }),
    host("web-02", { proxyConfig: { type: "socks5", host: "   ", port: 1080 } }),
    host("web-03", { proxyConfig: { type: "command", host: "", port: 0, command: "  " } }),
  ]);

  assert.deepEqual(topology.nodes.filter((node) => node.kind === "proxy"), []);
  assert.deepEqual(edgesOf(topology, "via-proxy"), []);
});

test("the effective-host resolver is consulted, so an inherited proxy shows up", () => {
  const hosts = [host("web-01", { group: "prod" })];
  const topology = build(hosts, {
    resolveEffectiveHost: (resolved) => ({
      ...resolved,
      proxyConfig: { type: "http", host: "gw.local", port: 3128 },
    }),
  });

  // The stored host has no proxy of its own; only the resolver supplies one.
  assert.equal(hosts[0].proxyConfig, undefined);
  assert.deepEqual(edgesOf(topology, "via-proxy").map((edge) => edge.target), [
    "proxy:http://gw.local:3128",
  ]);
});

test("hosts sharing a /24 get a subnet node; a lone host in its /24 does not", () => {
  const topology = build([
    host("web-01", { hostname: "10.0.0.5" }),
    host("web-02", { hostname: "10.0.0.9" }),
    host("db-01", { hostname: "10.0.1.5" }),
    host("named", { hostname: "db.example.com" }),
  ]);

  assert.deepEqual(topology.nodes.filter((node) => node.kind === "subnet"), [
    { id: "subnet:10.0.0.0/24", kind: "subnet", label: "10.0.0.0/24", subnet: "10.0.0.0/24" },
  ]);
  assert.deepEqual(
    edgesOf(topology, "same-subnet").map((edge) => [edge.source, edge.target]),
    [
      ["host:web-01", "subnet:10.0.0.0/24"],
      ["host:web-02", "subnet:10.0.0.0/24"],
    ],
  );
});

test("nodes come out grouped by kind, in vault order within each kind", () => {
  const topology = build([
    host("web-01", { group: "prod", hostname: "10.0.0.5" }),
    host("web-02", {
      hostname: "10.0.0.9",
      proxyConfig: { type: "socks5", host: "1.2.3.4", port: 1080 },
    }),
  ]);

  assert.deepEqual(topology.nodes.map((node) => node.kind), [
    "group", "host", "host", "subnet", "proxy",
  ]);
});

test("a host with no label falls back to its hostname, then to its id", () => {
  const topology = build([host("h1", { label: "  ", hostname: "10.0.0.5" }), host("h2", { label: "", hostname: "" })]);

  assert.equal(nodeById(topology, "host:h1")?.label, "10.0.0.5");
  assert.equal(nodeById(topology, "host:h2")?.label, "h2");
});
