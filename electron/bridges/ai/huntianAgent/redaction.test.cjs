"use strict";

// Write-time secret gate (huntianAgent.md §memory write protocol step 3):
// redact on the way in, and REFUSE anything that still looks like a secret.

const test = require("node:test");
const assert = require("node:assert/strict");

const {
  redactSecrets,
  containsSecretLikeToken,
  scrubForStorage,
  redactValueDeep,
  isSecretKey,
} = require("./redaction.cjs");

test("assignments, flags, bearer tokens and URL credentials are redacted", () => {
  assert.equal(redactSecrets("password=hunter2"), "password=[REDACTED]");
  // Mirrors modelSecretRedaction.ts exactly: the plain-assignment pass runs
  // after the quoted one and re-matches the already-redacted value, so the
  // quotes drop — parity with the renderer scrubber is the requirement.
  assert.equal(redactSecrets('db_password: "hunter2"'), "db_password:[REDACTED]");
  assert.equal(redactSecrets("mysql --password secret123"), "mysql --password [REDACTED]");
  assert.equal(redactSecrets("curl -H 'Authorization: Bearer abcdefghijklmnop'"), "curl -H 'Authorization: Bearer [REDACTED]'");
  assert.equal(redactSecrets("git clone https://user:pass@github.com/x/y"), "git clone https://user:[REDACTED]@github.com/x/y");
  assert.equal(redactSecrets("token ghp_abcdefghijklmnopqrstuvwxyz1234"), "token [REDACTED]");
  assert.equal(redactSecrets("nothing secret here"), "nothing secret here");
});

test("private key blocks are redacted whole", () => {
  const text = "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nblob\nblob2\n-----END OPENSSH PRIVATE KEY-----\nafter";
  assert.equal(redactSecrets(text), "before\n[REDACTED]\nafter");
});

test("residual key material the redactor cannot rewrite is detected", () => {
  assert.equal(containsSecretLikeToken("deploy key AKIAIOSFODNN7EXAMPLE ok"), true);
  assert.equal(containsSecretLikeToken("-----BEGIN RSA PRIVATE KEY-----"), true, "unpaired header");
  assert.equal(containsSecretLikeToken("eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0In0.abcdefghij"), true);
  assert.equal(containsSecretLikeToken("ssh-rsa AAAAB3NzaC1yc2EAAAADAQABAAABgQDxXy9Zk4MpQ7vL2nR8tY1wE5uI3oP6aSdF host"), true);
  assert.equal(containsSecretLikeToken("restart web via systemctl"), false);
  assert.equal(containsSecretLikeToken("password=[REDACTED]"), false);
});

test("scrubForStorage redacts, and rejects what is still secret afterwards", () => {
  const ok = scrubForStorage("the deploy password=hunter2 works");
  assert.deepEqual(ok, { text: "the deploy password=[REDACTED] works", rejected: false });
  const bad = scrubForStorage("use AWS key AKIAIOSFODNN7EXAMPLE for deploys");
  assert.equal(bad.rejected, true);
});

test("deep redaction masks secret-named keys in structures", () => {
  assert.equal(isSecretKey("accessToken"), true);
  assert.equal(isSecretKey("hostname"), false);
  const redacted = redactValueDeep({
    host: "web01",
    apiToken: "abc123",
    nested: { password: "x", command: "systemctl restart web --token t0k3nvalue" },
    list: ["bearer Bearer abcdefgh12345678", 42],
  });
  assert.deepEqual(redacted, {
    host: "web01",
    apiToken: "[REDACTED]",
    nested: { password: "[REDACTED]", command: "systemctl restart web --token [REDACTED]" },
    list: ["bearer Bearer [REDACTED]", 42],
  });
});
