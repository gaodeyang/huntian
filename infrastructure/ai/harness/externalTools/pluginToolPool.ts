/**
 * The plugin tool pool (docs/huntian/spec.md §8.2).
 *
 * Plugins may contribute tools to the agent through the public contract's
 * `contributes.tools`. The host lists the contributions of every enabled
 * plugin and runs a call by routing the contribution's `rpcMethod` through the
 * plugin's own runtime — so a plugin tool is executed by the plugin, never by
 * the host, and the host RPC registry re-validates the method at dispatch.
 *
 * Like every external source, being "from a plugin" grants nothing: the tools
 * join an `external` group that `reset_equipped_tools` never touches, and the
 * permission engine evaluates each call. The contract has no read-only
 * declaration for a plugin tool, so each is treated as able to write and the
 * conservative self-check (§2.1) asks before the call.
 *
 * Unlike the MCP pool this holds no connection state — a call is a one-shot
 * IPC round trip — so the pool is built per turn and only caches the snapshot
 * between loop steps.
 */

import type { ExternalToolBinding, ExternalToolSnapshot } from './types';
import { EMPTY_EXTERNAL_TOOL_SNAPSHOT } from './types';
import { aggregateExternalTools, type ExternalToolDescriptor } from '../mcpClient/toolAggregator';

/** One plugin tool contribution as the bridge hands it over. */
export interface PluginToolEntry {
  pluginId: string;
  pluginVersion: string;
  pluginDisplayName: string;
  tool: {
    name: string;
    description: string;
    inputSchema: unknown;
    rpcMethod: string;
  };
}

/**
 * The bridge surface the pool needs. It is an interface rather than the global
 * `HuntianBridge` so the pool can be tested without Electron.
 */
export interface PluginToolBridge {
  listTools(): Promise<PluginToolEntry[]>;
  invokeTool(pluginId: string, name: string, args: Record<string, unknown>): Promise<unknown>;
}

export interface PluginToolPool {
  /** Re-lists the contributed tools and rebuilds the snapshot. */
  refresh(): Promise<ExternalToolSnapshot>;
  /** The last snapshot; empty until the first refresh resolves. */
  snapshot(): ExternalToolSnapshot;
}

/** The external tool-group id for one plugin. */
export function pluginGroupId(pluginId: string): string {
  return `plugin:${pluginId}`;
}

/** A plugin result is arbitrary JSON; the model reads it as text. */
function resultToText(result: unknown): string {
  if (typeof result === 'string') return result;
  if (result === undefined || result === null) return '';
  try {
    return JSON.stringify(result);
  } catch {
    return String(result);
  }
}

export function createPluginToolPool(bridge: PluginToolBridge): PluginToolPool {
  let current: ExternalToolSnapshot = EMPTY_EXTERNAL_TOOL_SNAPSHOT;

  const refresh = async (): Promise<ExternalToolSnapshot> => {
    let entries: PluginToolEntry[] = [];
    try {
      entries = await bridge.listTools();
    } catch {
      entries = [];
    }

    const descriptors: ExternalToolDescriptor[] = [];
    for (const entry of entries) {
      if (!entry?.pluginId || !entry.tool?.name) continue;
      descriptors.push({
        source: {
          groupId: pluginGroupId(entry.pluginId),
          label: `Plugin: ${entry.pluginDisplayName || entry.pluginId}`,
          scope: 'plugin',
          sourceName: entry.pluginId,
          stale: false,
        },
        toolName: entry.tool.name,
        description: entry.tool.description ?? '',
        inputSchema: entry.tool.inputSchema ?? { type: 'object', properties: {} },
        // The contract has no read-only declaration for a plugin tool, so it
        // is assumed able to write and the conservative self-check asks first.
        readOnly: false,
      });
    }

    const { groups, registrations } = aggregateExternalTools(descriptors);
    const bindings: ExternalToolBinding[] = registrations.map(registration => ({
      ...registration,
      execute: async (args: Record<string, unknown>): Promise<string> => {
        try {
          const result = await bridge.invokeTool(
            registration.sourceName,
            registration.remoteName,
            args ?? {},
          );
          return resultToText(result);
        } catch (error) {
          // A failure is reported as an error string, never thrown, so a
          // broken plugin cannot break the tool_use/tool_result pairing.
          return error instanceof Error ? error.message : String(error);
        }
      },
    }));

    current = { groups, bindings };
    return current;
  };

  return { refresh, snapshot: () => current };
}

/**
 * The optional bridge surface the pool needs.
 *
 * Every method is optional: a build without the plugin preload surface degrades
 * to an empty pool instead of failing the turn.
 */
export interface PluginBridgeSurface {
  listPluginTools?: (options?: { locale?: string }) => Promise<PluginToolEntry[]>;
  invokePluginTool?: (
    pluginId: string,
    name: string,
    args?: Record<string, unknown>,
  ) => Promise<unknown>;
}

/**
 * Adapts the preload surface to the pool's bridge interface. Returns undefined
 * when the surface is missing, so the caller can skip the pool entirely.
 */
export function createBridgePluginToolBridge(
  bridge: PluginBridgeSurface | undefined,
): PluginToolBridge | undefined {
  if (!bridge?.listPluginTools || !bridge?.invokePluginTool) return undefined;
  const surface = bridge;
  return {
    async listTools() {
      try {
        return (await surface.listPluginTools!()) ?? [];
      } catch {
        return [];
      }
    },
    invokeTool(pluginId, name, args) {
      return surface.invokePluginTool!(pluginId, name, args);
    },
  };
}
