import test from "node:test";
import assert from "node:assert/strict";

import { buildAITerminalSessionInfo } from "./buildAITerminalSessionInfo.ts";
import type { Host, TerminalSession } from "../types";

const baseHost = (overrides: Partial<Host> = {}): Host =>
  ({
    id: "h1",
    label: "sw1",
    hostname: "10.0.0.1",
    username: "admin",
    protocol: "ssh",
    ...overrides,
  } as Host);

const baseSession = (overrides: Partial<TerminalSession> = {}): TerminalSession =>
  ({
    id: "s1",
    hostId: "h1",
    protocol: "ssh",
    status: "connected",
    ...overrides,
  } as TerminalSession);

test("keeps explicit network deviceType", () => {
  const info = buildAITerminalSessionInfo(
    baseSession(),
    baseHost({ deviceType: "network" }),
    "linux",
  );
  assert.equal(info.deviceType, "network");
});

test("reports 'network' when the detected distro classifies as a network device (#2367)", () => {
  // Huawei VRP is a known network-device vendor id; the user has NOT flipped
  // Network Device Mode, so host.deviceType is unset.
  const info = buildAITerminalSessionInfo(
    baseSession(),
    baseHost({ distro: "huawei" }),
    "linux",
  );
  assert.equal(info.deviceType, "network");
});

test("does not force network for a normal linux distro", () => {
  const info = buildAITerminalSessionInfo(
    baseSession(),
    baseHost({ distro: "ubuntu" }),
    "linux",
  );
  assert.notEqual(info.deviceType, "network");
});

test("does not misclassify a distro that merely contains a vendor keyword as a substring", () => {
  // Classification is exact-match against the vendor id list, not a substring
  // scan: a custom distro string that merely embeds "cisco"/"huawei" must NOT
  // be treated as a network device (guards against a false positive that would
  // send raw, shell-unwrapped commands to a real POSIX host).
  for (const distro of ["cisco-lab-server", "my-huawei-cloud", "cisco linux", "fortinet-vm"]) {
    const info = buildAITerminalSessionInfo(
      baseSession(),
      baseHost({ distro }),
      "linux",
    );
    assert.notEqual(info.deviceType, "network", `distro "${distro}" should not be network`);
  }
});

test("suppresses network deviceType for Mosh sessions", () => {
  const info = buildAITerminalSessionInfo(
    baseSession({ moshEnabled: true }),
    baseHost({ distro: "huawei", deviceType: "network" }),
    "linux",
  );
  assert.equal(info.deviceType, undefined);
});

test("suppresses network deviceType for ET sessions", () => {
  const info = buildAITerminalSessionInfo(
    baseSession({ etEnabled: true }),
    baseHost({ deviceType: "network" }),
    "linux",
  );
  assert.equal(info.deviceType, undefined);
});

test("prefers a session custom name over the shared host label", () => {
  const info = buildAITerminalSessionInfo(
    baseSession({ customName: "Bastion - production" }),
    baseHost({ label: "Bastion" }),
    "linux",
  );
  assert.equal(info.label, "Bastion - production");
});

test("only saved remote hosts can receive persistent server approvals", () => {
  const saved = baseHost();
  assert.equal(buildAITerminalSessionInfo(baseSession(), saved, "linux", {
    allHosts: [saved],
  }).savedHostId, "h1");
  assert.equal(buildAITerminalSessionInfo(baseSession(), saved, "linux", {
    allHosts: [],
  }).savedHostId, undefined);
  const temporary = baseHost({ ephemeral: true });
  assert.equal(buildAITerminalSessionInfo(baseSession(), temporary, "linux", {
    allHosts: [temporary],
  }).savedHostId, undefined);
  assert.equal(buildAITerminalSessionInfo(baseSession({ protocol: "local" }), saved, "linux", {
    allHosts: [saved],
  }).savedHostId, undefined);
  assert.equal(buildAITerminalSessionInfo(baseSession({ protocol: "serial" }), saved, "linux", {
    allHosts: [saved],
  }).savedHostId, undefined);
});

test("the environment is the machine's top-level group", () => {
  // The fleet's unit of isolation: `prod/web` and `prod/db` are one
  // environment, `staging` is another.
  assert.equal(
    buildAITerminalSessionInfo(baseSession(), baseHost({ group: "prod/web" }), "linux").environment,
    "prod",
  );
  assert.equal(
    buildAITerminalSessionInfo(baseSession(), baseHost({ group: "prod/db" }), "linux").environment,
    "prod",
  );
  assert.equal(
    buildAITerminalSessionInfo(baseSession(), baseHost({ group: "staging" }), "linux").environment,
    "staging",
  );
});

test("a machine in no group belongs to no environment", () => {
  // The empty name is the machines that are in no group — an environment of
  // its own, not a member of every one.
  assert.equal(
    buildAITerminalSessionInfo(baseSession(), baseHost({ group: undefined }), "linux").environment,
    "",
  );
  assert.equal(
    buildAITerminalSessionInfo(baseSession(), baseHost({ group: "" }), "linux").environment,
    "",
  );
});
