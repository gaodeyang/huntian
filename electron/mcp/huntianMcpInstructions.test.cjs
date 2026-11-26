"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  HUNTIAN_MCP_SERVER_INSTRUCTIONS,
} = require("./huntianMcpInstructions.cjs");

test("MCP server instructions route Huntian terminal work through environment discovery", () => {
  assert.ok(HUNTIAN_MCP_SERVER_INSTRUCTIONS.length <= 512);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /call get_environment first/i);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /label or hostname/i);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /sessionId/);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /Never use the local shell/i);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /vault_hosts_list and host_open/);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /load_huntian_tools/);
  assert.match(HUNTIAN_MCP_SERVER_INSTRUCTIONS, /15 core tools/);
});

test("stdio MCP server publishes the routing instructions during initialization", () => {
  const source = fs.readFileSync(
    path.join(__dirname, "huntian-mcp-server.cjs"),
    "utf8",
  );
  assert.match(source, /instructions:\s*HUNTIAN_MCP_SERVER_INSTRUCTIONS/);
});
