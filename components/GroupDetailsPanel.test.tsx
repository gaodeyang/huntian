import test from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { GROUP_FIELDS_CARRIED_OVER } from "../domain/groupConfig.ts";
import {
  hasGroupSshFields,
  hasGroupTelnetFields,
  includeMissingIdentityOption,
  resolveGroupFormIdentityId,
  selectGroupSshIdentity,
  selectGroupTelnetIdentity,
} from "./GroupDetailsPanel.tsx";

/** The field names of an interface body in a source file. */
function interfaceFields(source: string, name: string): string[] {
  const start = source.indexOf(`export interface ${name} {`);
  assert.notEqual(start, -1, `${name} is not in the source`);
  const body = source.slice(start);
  const end = body.indexOf("\n}");
  assert.notEqual(end, -1, `${name} has no closing brace`);
  const fields: string[] = [];
  for (const line of body.slice(0, end).split("\n")) {
    const match = /^\s*([a-zA-Z]\w*)\??:/.exec(line);
    if (match) fields.push(match[1]);
  }
  return fields;
}

/** The property keys of an object literal that starts at a marker. */
function objectLiteralKeys(source: string, marker: string): Set<string> {
  const start = source.indexOf(marker);
  assert.notEqual(start, -1, `${marker} is not in the source`);
  const body = source.slice(start + marker.length);
  const open = body.indexOf("{");
  assert.notEqual(open, -1, `${marker} has no object literal`);
  let depth = 0;
  let close = -1;
  for (let index = open; index < body.length; index += 1) {
    if (body[index] === "{") depth += 1;
    else if (body[index] === "}") {
      depth -= 1;
      if (depth === 0) {
        close = index;
        break;
      }
    }
  }
  assert.notEqual(close, -1, `${marker} has no closing brace`);
  const block = body.slice(open, close + 1);
  const keys = new Set<string>();
  const pattern = /([a-zA-Z]\w*)\s*:/g;
  let match = pattern.exec(block);
  while (match) {
    keys.add(match[1]);
    match = pattern.exec(block);
  }
  return keys;
}

test("GroupDetailsPanel treats an empty SSH identity as an explicit setting", () => {
  assert.equal(hasGroupSshFields({ identityId: "" }), true);
  assert.equal(hasGroupSshFields({}), false);
});

test("GroupDetailsPanel keeps the SSH section when X11 forwarding is set", () => {
  assert.equal(hasGroupSshFields({ x11Forwarding: true }), true);
  assert.equal(hasGroupSshFields({ x11Forwarding: false }), true);
});

test("GroupDetailsPanel treats cleared telnet credentials as explicit settings", () => {
  assert.equal(hasGroupTelnetFields({ telnetUsername: "" }), true);
  assert.equal(hasGroupTelnetFields({ telnetPassword: "" }), true);
  assert.equal(hasGroupTelnetFields({ telnetIdentityId: "identity-1" }), true);
  assert.equal(hasGroupTelnetFields({}), false);
});

test("GroupDetailsPanel replaces manual SSH credentials with a reusable identity", () => {
  const result = selectGroupSshIdentity(
    {
      username: "manual",
      password: "secret",
      identityFileId: "key-1",
      identityFilePaths: ["~/.ssh/id_ed25519"],
    },
    {
      id: "identity-1",
      label: "Shared admin",
      username: "admin",
      authMethod: "password",
      created: 1,
    },
  );

  assert.equal(result.identityId, "identity-1");
  assert.equal(result.username, "admin");
  assert.equal(result.password, undefined);
  assert.equal(result.identityFileId, undefined);
  assert.equal(result.identityFilePaths, undefined);
});

test("GroupDetailsPanel replaces manual Telnet credentials with a reusable identity", () => {
  const result = selectGroupTelnetIdentity(
    { telnetUsername: "manual", telnetPassword: "secret" },
    "identity-1",
  );

  assert.equal(result.telnetIdentityId, "identity-1");
  assert.equal(result.telnetUsername, undefined);
  assert.equal(result.telnetPassword, undefined);
});

test("GroupDetailsPanel explicitly clears inherited identities for manual credentials", () => {
  const ssh = selectGroupSshIdentity({}, undefined, "", "parent-ssh-identity");
  const telnet = selectGroupTelnetIdentity({}, "", "parent-telnet-identity");

  assert.equal(ssh.identityId, "");
  assert.equal(telnet.telnetIdentityId, "");
});

test("GroupDetailsPanel clears key authentication before switching to a manual password", () => {
  const selected = selectGroupSshIdentity(
    {},
    {
      id: "key-identity",
      label: "Key identity",
      username: "admin",
      authMethod: "key",
      keyId: "key-1",
      created: 1,
    },
  );
  const cleared = selectGroupSshIdentity(selected, undefined);
  const manual = { ...cleared, username: "operator", password: "secret" };

  assert.equal(manual.identityId, undefined);
  assert.equal(manual.authMethod, undefined);
  assert.equal(manual.username, "operator");
  assert.equal(manual.password, "secret");
});

test("GroupDetailsPanel keeps a deleted identity visible so it can be cleared", () => {
  const options = includeMissingIdentityOption([], "deleted-identity", "Identity not found");

  assert.deepEqual(options, [{ value: "deleted-identity", label: "Identity not found" }]);
});

test("GroupDetailsPanel shows saved child manual credentials instead of a parent identity", () => {
  assert.equal(
    resolveGroupFormIdentityId(
      { username: "child-user", password: "child-password" },
      "parent-ssh-identity",
      "ssh",
    ),
    undefined,
  );
  assert.equal(
    resolveGroupFormIdentityId(
      { telnetUsername: "child-user", telnetPassword: "child-password" },
      "parent-telnet-identity",
      "telnet",
    ),
    undefined,
  );
});

/**
 * The panel rebuilds a group config from its own form, so a field it does not
 * write is a field it drops. This guard reads the model and the panel and
 * asserts that every field is either written by the panel or explicitly
 * carried over — a field added to GroupConfig without one of the two is
 * silently lost the next time somebody saves that panel.
 */
test("GroupDetailsPanel claims every group field, or carries it over", () => {
  const models = readFileSync(
    fileURLToPath(new URL("../domain/models/connection.ts", import.meta.url)),
    "utf8",
  );
  const panel = readFileSync(
    fileURLToPath(new URL("./GroupDetailsPanel.tsx", import.meta.url)),
    "utf8",
  );

  const modelFields = interfaceFields(models, "GroupConfig");
  const writtenFields = objectLiteralKeys(panel, "const result: GroupConfig =");
  const carried = new Set<string>(GROUP_FIELDS_CARRIED_OVER);

  const unclaimed = modelFields.filter(
    (field) => !writtenFields.has(field) && !carried.has(field),
  );
  assert.deepEqual(unclaimed, []);
});
