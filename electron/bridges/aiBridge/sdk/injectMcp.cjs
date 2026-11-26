"use strict";

/**
 * Build the huntian-mcp-server config to inject into an SDK agent as an
 * EXTERNAL MCP server. Reuses mcpServerBridge.buildMcpServerConfig (unchanged)
 * so the approval/scope/blocklist layer is identical across integrations.
 *
 * Returns an array of huntian MCP server configs (0 or 1 entry):
 *   { name, type:'stdio', command, args, env:[{name,value}, ...] }
 * Each driver converts this neutral shape into its SDK's MCP format.
 */
async function buildInjectedMcpServers({
  mcpServerBridge,
  chatSessionId,
  toolIntegrationMode,
  delegationTag,
}) {
  try {
    // Start the huntian control host for BOTH modes. getOrCreateHost binds the
    // TCP server and writes the huntian-ai discovery file on bind:
    //   - mcp mode: the host is injected below as an MCP server.
    //   - skills mode: the agent reaches the host through that discovery file via
    //     the huntian CLI. Skipping this in skills mode left no host for the CLI
    //     to find, so every `huntian-ai` call failed with APP_NOT_RUNNING.
    const mcpPort = await mcpServerBridge.getOrCreateHost();
    // Skills mode drives the huntian CLI, not an injected MCP server.
    if (toolIntegrationMode !== "mcp") return [];
    const scopedIds = mcpServerBridge.getScopedSessionIds(chatSessionId);
    const huntianMcpConfig = mcpServerBridge.buildMcpServerConfig(
      mcpPort,
      scopedIds,
      chatSessionId,
    );
    if (mcpServerBridge.isPluginAgentConversation?.(chatSessionId)) {
      const delegated = mcpServerBridge.getPluginAgentMcpConfiguration(chatSessionId, delegationTag);
      // Replace, never append alongside, the app-wide credential. These values
      // stay in the managed subprocess configuration and never reach the plugin.
      huntianMcpConfig.env = huntianMcpConfig.env.filter((entry) => ![
        "HUNTIAN_MCP_TOKEN", "HUNTIAN_MCP_DEBUG", "HUNTIAN_MCP_PERMISSION_MODE",
      ].includes(entry.name));
      huntianMcpConfig.env.push(
        { name: "HUNTIAN_MCP_TOKEN", value: delegated.token },
        { name: "HUNTIAN_MCP_PERMISSION_MODE", value: "confirm" },
        { name: "HUNTIAN_MCP_DELEGATED_TOOLS", value: JSON.stringify(delegated.tools) },
      );
    }
    return [huntianMcpConfig];
  } catch (err) {
    if (mcpServerBridge.isPluginAgentConversation?.(chatSessionId)) throw Error("Delegated Agent MCP is unavailable");
    console.error("[sdk] Failed to ensure huntian host / inject MCP server:", err?.message || err);
    return [];
  }
}

/**
 * Convert the neutral env-pair array ([{name,value}]) used by
 * buildMcpServerConfig into a plain {KEY:VALUE} object, which is what the
 * claude/codex/copilot SDKs expect for an MCP server's env field.
 */
function mcpEnvPairsToObject(envPairs) {
  const out = {};
  if (Array.isArray(envPairs)) {
    for (const pair of envPairs) {
      if (pair && typeof pair.name === "string" && typeof pair.value === "string") {
        out[pair.name] = pair.value;
      }
    }
  }
  return out;
}

module.exports = { buildInjectedMcpServers, mcpEnvPairsToObject };
