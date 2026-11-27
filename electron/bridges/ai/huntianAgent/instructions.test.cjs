"use strict";

// INSTRUCTIONS.md (docs/huntian/spec.md §11 `instructions.test.ts`): the
// over-budget injection carries a visible truncation marker, and the file on
// disk is NEVER modified by the cap. Plus fresh-read semantics and the
// empty/missing cases.

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  createInstructionsStore,
  truncateToBudget,
  TRUNCATION_MARKER,
  INSTRUCTIONS_FILE_NAME,
} = require("./instructions.cjs");

async function makeStore({ instructionsBudget = 4000, text = null } = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-instructions-"));
  if (text !== null) await fs.writeFile(path.join(root, INSTRUCTIONS_FILE_NAME), text, "utf8");
  const store = createInstructionsStore({ root, getSettings: () => ({ instructionsBudget }) });
  return { root, store, file: path.join(root, INSTRUCTIONS_FILE_NAME) };
}

test("missing and empty files inject nothing", async () => {
  const absent = await makeStore();
  assert.equal(await absent.store.buildInjection(), null);

  const empty = await makeStore({ text: "   \n\t \n" });
  assert.equal(await empty.store.buildInjection(), null);
});

test("under-budget text is injected verbatim (trimmed)", async () => {
  const { store } = await makeStore({ text: "\n\nAlways confirm before restarting production.\n\n" });
  assert.equal(await store.buildInjection(), "Always confirm before restarting production.");
});

test("over-budget injection is truncated with a visible marker", async () => {
  const long = "a".repeat(50) + " IMPORTANT RULE " + "b".repeat(5000);
  const { store } = await makeStore({ instructionsBudget: 200, text: long });
  const injected = await store.buildInjection();

  assert.equal(injected.length, 200, "cap is exact — marker included");
  assert.ok(injected.endsWith(TRUNCATION_MARKER));
  assert.ok(injected.startsWith("a".repeat(50)));
});

test("the cap never modifies the file on disk", async () => {
  const long = "x".repeat(9000);
  const { store, file } = await makeStore({ instructionsBudget: 300, text: long });
  await store.buildInjection();
  await store.buildInjection();
  assert.equal(await fs.readFile(file, "utf8"), long, "file untouched by injection");
});

test("truncateToBudget pure function: exact-budget, marker fits, tiny budgets", () => {
  assert.equal(truncateToBudget("short", 100), "short");
  assert.equal(truncateToBudget("x".repeat(100), 100), "x".repeat(100), "exactly at budget passes");

  const marker = TRUNCATION_MARKER;
  const capped = truncateToBudget("y".repeat(1000), marker.length + 11);
  assert.equal(capped, "y".repeat(10) + "\n" + marker);

  // Budget smaller than the marker: keep nothing, marker still visible
  // (visibility beats the cap — the model must know text was cut).
  assert.equal(truncateToBudget("y".repeat(50), 5), "\n" + marker);
});

test("the file is read fresh every turn — external edits apply immediately", async () => {
  const { store, file } = await makeStore({ text: "version one" });
  assert.equal(await store.buildInjection(), "version one");

  // The user edits the file behind the app's back (a text editor).
  await fs.writeFile(file, "version two", "utf8");
  assert.equal(await store.buildInjection(), "version two", "no stale cache");
});

test("write() is the user-facing setter and round-trips atomically", async () => {
  const { store, file, root } = await makeStore();
  await store.write("# My rules\n\n1. Never drop tables.\n");
  assert.equal(await fs.readFile(file, "utf8"), "# My rules\n\n1. Never drop tables.\n");
  assert.equal(await store.read(), "# My rules\n\n1. Never drop tables.\n");

  await store.write("replaced");
  assert.equal(await store.read(), "replaced");

  const leftovers = (await fs.readdir(root)).filter((name) => name.endsWith(".tmp"));
  assert.deepEqual(leftovers, [], "atomic rename leaves no tmp files");
});

test("an explicit budget argument overrides the settings budget", async () => {
  const { store } = await makeStore({ instructionsBudget: 4000, text: "z".repeat(500) });
  const injected = await store.buildInjection({ budget: 60 });
  assert.equal(injected.length, 60);
  assert.ok(injected.endsWith(TRUNCATION_MARKER));
});
