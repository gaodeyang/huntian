import test from "node:test";
import assert from "node:assert/strict";

import {
  formatXshellProxySpec,
  parseXshellIni,
  parseXshellSession,
  readXshellPort,
  readXshellProtocol,
} from "./xshell.ts";
import {
  detectVaultImportFormat,
  importVaultHostsFromText,
} from "../vaultImport.ts";

const xshSession = [
  "[CONNECTION]",
  "Host=10.0.0.5",
  "Port=2222",
  "UserName=ops",
  "Protocol=SSH",
  "Description=web tier",
  "",
  "[PROXY]",
  "Host=bastion.example.com",
  "Port=22",
  "UserName=jump",
].join("\n");

test("parseXshellIni lowercases sections and keys and skips comments", () => {
  const sections = parseXshellIni([
    "; comment",
    "# another",
    "[Connection]",
    "HOST=example.com",
    'Port="22"',
    "Port=",
    "UserName=ops",
  ].join("\n"));
  const connection = sections.get("connection");
  assert.ok(connection);
  assert.equal(connection.get("host"), "example.com");
  assert.equal(connection.get("port"), "22");
  assert.equal(connection.get("username"), "ops");
});

test("parseXshellIni keeps the first value but lets non-empty replace empty", () => {
  const sections = parseXshellIni([
    "[CONNECTION]",
    "Host=",
    "Host=second.example.com",
    "Port=22",
    "Port=2222",
  ].join("\n"));
  const connection = sections.get("connection");
  assert.ok(connection);
  assert.equal(connection.get("host"), "second.example.com");
  assert.equal(connection.get("port"), "22");
});

test("readXshellPort rejects out-of-range and non-numeric values", () => {
  assert.equal(readXshellPort("22"), 22);
  assert.equal(readXshellPort("65535"), 65535);
  assert.equal(readXshellPort("0"), undefined);
  assert.equal(readXshellPort("65536"), undefined);
  assert.equal(readXshellPort("ssh"), undefined);
  assert.equal(readXshellPort(undefined), undefined);
});

test("readXshellProtocol maps NetSarang protocol names", () => {
  assert.equal(readXshellProtocol("SSH"), "ssh");
  assert.equal(readXshellProtocol("SSH2"), "ssh");
  assert.equal(readXshellProtocol("SFTP"), "ssh");
  assert.equal(readXshellProtocol("Telnet"), "telnet");
  assert.equal(readXshellProtocol("Serial"), "unsupported");
  assert.equal(readXshellProtocol(""), undefined);
});

test("parseXshellSession reads connection, port, user and proxy section", () => {
  const session = parseXshellSession(xshSession);
  assert.ok(session);
  assert.equal(session.hostname, "10.0.0.5");
  assert.equal(session.port, 2222);
  assert.equal(session.username, "ops");
  assert.equal(session.protocol, "ssh");
  assert.equal(session.description, "web tier");
  assert.deepEqual(session.proxy, {
    hostname: "bastion.example.com",
    port: 22,
    username: "jump",
  });
});

test("parseXshellSession accepts the legacy [Host] section and inline proxy keys", () => {
  const session = parseXshellSession([
    "[Host]",
    "Host=legacy.example.com",
    "ProxyHost=proxy.example.com",
    "ProxyPort=1080",
    "ProxyUserName=gate",
  ].join("\n"));
  assert.ok(session);
  assert.equal(session.hostname, "legacy.example.com");
  assert.deepEqual(session.proxy, {
    hostname: "proxy.example.com",
    port: 1080,
    username: "gate",
  });
});

test("parseXshellSession returns null without a connection section", () => {
  assert.equal(parseXshellSession("[OPTIONS]\nTheme=Dark\n"), null);
});

test("parseXshellSession returns null when nothing identifies a session", () => {
  assert.equal(parseXshellSession("[CONNECTION]\nDescription=empty\n"), null);
});

test("formatXshellProxySpec renders user@host:port specs", () => {
  assert.equal(
    formatXshellProxySpec({ hostname: "bastion", port: 22, username: "jump" }),
    "jump@bastion:22",
  );
  assert.equal(formatXshellProxySpec({ hostname: "bastion" }), "bastion");
  assert.equal(
    formatXshellProxySpec({ hostname: "bastion", port: 1080 }),
    "bastion:1080",
  );
});

test("detectVaultImportFormat recognizes xsh session files", () => {
  assert.equal(detectVaultImportFormat(xshSession), "xshell");
  assert.equal(
    detectVaultImportFormat("[CONNECTION]\nHost=a.example.com\nPort=22\n"),
    "xshell",
  );
});

test("importVaultHostsFromText imports an xsh session with proxy chain", () => {
  const result = importVaultHostsFromText("xshell", xshSession, {
    fileName: "web01.xsh",
  });
  assert.equal(result.stats.parsed, 1);
  assert.equal(result.hosts.length, 2);
  const target = result.hosts.find((host) => host.hostname === "10.0.0.5");
  const jump = result.hosts.find((host) => host.hostname === "bastion.example.com");
  assert.ok(target && jump);
  assert.equal(target.label, "web01");
  assert.equal(target.port, 2222);
  assert.equal(target.username, "ops");
  assert.equal(target.notes, "web tier");
  assert.equal(target.protocol, "ssh");
  assert.deepEqual(target.hostChain, { hostIds: [jump.id] });
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].level, "warning");
  assert.match(result.issues[0].message, /created inline jump host/);
});

test("importVaultHostsFromText falls back to the default label without a file name", () => {
  const result = importVaultHostsFromText("xshell", "[CONNECTION]\nHost=10.1.1.1\n");
  assert.equal(result.hosts.length, 1);
  assert.equal(result.hosts[0].label, "Xshell Session");
});

test("importVaultHostsFromText warns when the session has no host", () => {
  const result = importVaultHostsFromText("xshell", "[CONNECTION]\nProtocol=SSH\n");
  assert.equal(result.hosts.length, 0);
  assert.equal(result.stats.skipped, 1);
  assert.equal(result.issues[0].level, "warning");
  assert.match(result.issues[0].message, /missing host/);
});

test("importVaultHostsFromText skips unsupported protocols", () => {
  const result = importVaultHostsFromText(
    "xshell",
    "[CONNECTION]\nHost=10.2.2.2\nProtocol=Serial\n",
  );
  assert.equal(result.hosts.length, 0);
  assert.equal(result.stats.skipped, 1);
  assert.match(result.issues[0].message, /unsupported protocol/);
});

test("importVaultHostsFromText warns when no connection settings exist", () => {
  const result = importVaultHostsFromText("xshell", "[OPTIONS]\nTheme=Dark\n");
  assert.equal(result.hosts.length, 0);
  assert.equal(result.stats.parsed, 0);
  assert.match(result.issues[0].message, /no connection settings/);
});

test("importVaultHostsFromText maps telnet sessions", () => {
  const result = importVaultHostsFromText(
    "xshell",
    "[CONNECTION]\nHost=10.3.3.3\nProtocol=Telnet\nPort=23\n",
  );
  assert.equal(result.hosts.length, 1);
  assert.equal(result.hosts[0].protocol, "telnet");
  assert.equal(result.hosts[0].port, 23);
});
