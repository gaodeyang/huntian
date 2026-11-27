"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");

const {
  AGENT_NAME_PATTERN,
  DEFAULT_MAX_DEPTH,
  HARD_MAX_DEPTH,
  createAgentDefinitionStore,
  parseAgentDefinition,
  parseFrontmatter,
} = require("./agentDefs.cjs");

const KNOWN = new Set(["terminal.execute", "sftp.read"]);

async function withStore(run, markdownByName = {}) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-agent-defs-"));
  try {
    const agentsRoot = path.join(root, "agents");
    await fs.mkdir(agentsRoot, { recursive: true });
    for (const [name, markdown] of Object.entries(markdownByName)) {
      await fs.writeFile(path.join(agentsRoot, `${name}.md`), markdown, "utf8");
    }
    return await run(createAgentDefinitionStore({ root, knownCapabilityIds: KNOWN }), root);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
}

test("the agent name pattern rejects traversal and separators", () => {
  assert.equal(AGENT_NAME_PATTERN.test("inspector"), true);
  assert.equal(AGENT_NAME_PATTERN.test("log-reader_2"), true);
  assert.equal(AGENT_NAME_PATTERN.test("../evil"), false);
  assert.equal(AGENT_NAME_PATTERN.test("a/b"), false);
  assert.equal(AGENT_NAME_PATTERN.test(""), false);
});

test("parseFrontmatter reads scalars, inline lists and block lists", () => {
  const { data, body } = parseFrontmatter([
    "---",
    "name: inspector",
    "description: Reads the logs",
    "tools: [sftp.read, terminal.execute]",
    "maxDepth: 1",
    "---",
    "The body.",
  ].join("\n"));
  assert.equal(data.name, "inspector");
  assert.equal(data.description, "Reads the logs");
  assert.deepEqual(data.tools, ["sftp.read", "terminal.execute"]);
  assert.equal(data.maxDepth, "1");
  assert.equal(body.trim(), "The body.");
});

test("parseFrontmatter reads a block list", () => {
  const { data } = parseFrontmatter([
    "---",
    "name: inspector",
    "tools:",
    "  - sftp.read",
    "  - terminal.execute",
    "---",
    "body",
  ].join("\n"));
  assert.deepEqual(data.tools, ["sftp.read", "terminal.execute"]);
});

test("a definition without frontmatter keeps the whole file as the body", () => {
  const definition = parseAgentDefinition("Just a role.", "inspector");
  assert.equal(definition.name, "inspector");
  assert.equal(definition.instruction, "Just a role.");
  assert.deepEqual(definition.tools, []);
});

test("readDefinition loads a definition from disk", async () => {
  await withStore(async (store) => {
    const definition = await store.readDefinition("inspector");
    assert.equal(definition.name, "inspector");
    assert.equal(definition.description, "Reads the logs");
    assert.deepEqual(definition.tools, ["sftp.read"]);
    assert.equal(definition.instruction, "Read the log and report.");
    // An unknown name has no definition — the spawn tool refuses instead.
    assert.equal(await store.readDefinition("missing"), undefined);
  }, {
    inspector: [
      "---",
      "name: inspector",
      "description: Reads the logs",
      "tools: [sftp.read]",
      "---",
      "Read the log and report.",
    ].join("\n"),
  });
});

test("listDefinitions returns the sorted definitions and skips non-markdown files", async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "huntian-agent-defs-"));
  try {
    const agentsRoot = path.join(root, "agents");
    await fs.mkdir(agentsRoot, { recursive: true });
    await fs.writeFile(path.join(agentsRoot, "beta.md"), "---\nname: beta\n---\nB", "utf8");
    await fs.writeFile(path.join(agentsRoot, "alpha.md"), "---\nname: alpha\n---\nA", "utf8");
    await fs.writeFile(path.join(agentsRoot, "notes.txt"), "ignored", "utf8");
    const store = createAgentDefinitionStore({ root, knownCapabilityIds: KNOWN });
    const definitions = await store.listDefinitions();
    assert.deepEqual(definitions.map(definition => definition.name), ["alpha", "beta"]);
  } finally {
    await fs.rm(root, { recursive: true, force: true });
  }
});

test("resolveDefinition narrows the definition against the parent's caps", async () => {
  await withStore(async (store) => {
    const definition = {
      name: "inspector",
      description: "Reads the logs",
      tools: ["sftp.read", "terminal.execute"],
      instruction: "Read.",
    };
    const resolved = store.resolveDefinition(definition, {
      parentCapabilityIds: ["sftp.read"],
      maxDepthCeiling: HARD_MAX_DEPTH,
    });
    // The definition may only take tools away — never add.
    assert.deepEqual(resolved.allowedCapabilityIds, ["sftp.read"]);
    assert.deepEqual(resolved.droppedTools, ["terminal.execute"]);
    assert.deepEqual(resolved.unknownTools, []);
    assert.deepEqual(resolved.definition.tools, ["sftp.read"]);
  });
});

test("resolveDefinition drops unknown capability ids with a log", async () => {
  await withStore(async (store) => {
    const warnings = [];
    const originalWarn = console.warn;
    console.warn = (...args) => { warnings.push(args.join(" ")); };
    try {
      const resolved = store.resolveDefinition({
        name: "inspector",
        description: "",
        tools: ["sftp.read", "does.not.exist"],
        instruction: "Read.",
      }, {
        parentCapabilityIds: ["sftp.read", "does.not.exist"],
        maxDepthCeiling: HARD_MAX_DEPTH,
      });
      assert.deepEqual(resolved.allowedCapabilityIds, ["sftp.read"]);
      assert.deepEqual(resolved.unknownTools, ["does.not.exist"]);
    } finally {
      console.warn = originalWarn;
    }
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /unknown capability "does\.not\.exist"/);
    assert.match(warnings[0], /dropped/);
  });
});

test("a definition cannot raise maxDepth above the hard ceiling", async () => {
  await withStore(async (store) => {
    const resolved = store.resolveDefinition({
      name: "inspector",
      description: "",
      tools: ["sftp.read"],
      maxDepth: 9,
      instruction: "Read.",
    }, {
      parentCapabilityIds: ["sftp.read"],
      maxDepthCeiling: HARD_MAX_DEPTH,
    });
    assert.equal(resolved.maxDepth, HARD_MAX_DEPTH);
  });
});

test("a definition lowers maxDepth when it declares a smaller one", async () => {
  await withStore(async (store) => {
    const resolved = store.resolveDefinition({
      name: "inspector",
      description: "",
      tools: ["sftp.read"],
      instruction: "Read.",
    }, {
      parentCapabilityIds: ["sftp.read"],
      maxDepthCeiling: HARD_MAX_DEPTH,
    });
    assert.equal(resolved.maxDepth, DEFAULT_MAX_DEPTH);
  });
});
