/**
 * The contract shared by every external tool source (docs/huntian/spec.md §8).
 *
 * MCP servers and plugins both contribute tools the agent may call. They are
 * "external" in two senses: they live in an `external`-scope group that
 * `reset_equipped_tools` never touches, and they are evaluated by the
 * permission engine like any other call — being "from outside" grants
 * nothing.
 *
 * The types live here, above both sources, so the agent's tool pool does not
 * care whether a tool arrived over MCP or from a plugin.
 */

/** Which kind of source contributed a tool. */
export type ExternalToolScope = 'mcp' | 'plugin';

/**
 * The declared effect of an external tool on the world.
 *
 * `write` drives the conservative default self-check (§2.1): a tool that
 * declares a write effect is asked about, never silently allowed. A source
 * that knows its tool is safe may opt out explicitly with `selfCheck: 'none'`.
 */
export interface ExternalToolPolicy {
  write: boolean;
  selfCheck: 'none' | 'conservative';
}

/** Where a set of external tools came from. */
export interface ExternalToolSource {
  /** The external group id, e.g. `mcp:filesystem` or `plugin:my-plugin`. */
  groupId: string;
  /** The group label the model sees. */
  label: string;
  /** The source kind — an MCP server or a plugin. */
  scope: ExternalToolScope;
  /**
   * The short name of the source (the server name or the plugin id). It is
   * the slug in the model-visible tool name and the prefix of the synthetic
   * capability id.
   */
  sourceName: string;
  /**
   * The tool list came from the on-disk cache because the server was
   * unreachable. Cached tools stay callable but are badged as stale.
   */
  stale?: boolean;
}

/** A discovered tool, before it is bound to a way of running it. */
export interface ExternalToolRegistration {
  /** The model-visible tool name — unique across every source. */
  name: string;
  /** The capability id: used for the group partition and permission rules. */
  capabilityId: string;
  description: string;
  inputSchema: unknown;
  /** The remote name, for the call. */
  remoteName: string;
  /** The group this tool belongs to. */
  groupId: string;
  /** The short name of the source that contributed the tool. */
  sourceName: string;
  scope: ExternalToolScope;
  /** True when the tool list came from the cache. */
  stale: boolean;
  policy: ExternalToolPolicy;
}

/**
 * A registration plus the way to run it. The agent's tool pool holds
 * bindings; a registration alone is inert.
 */
export interface ExternalToolBinding extends ExternalToolRegistration {
  /**
   * Runs the tool and returns the text the model sees. A failure is reported
   * as an error string rather than thrown, so a broken server never breaks
   * the tool_use/tool_result pairing.
   */
  execute(args: Record<string, unknown>): Promise<string>;
}

/** The live external tool pool the agent reads on every step. */
export interface ExternalToolSnapshot {
  /** One group per source, all with scope `external`. */
  groups: import('../turnDrivers/policyOps/opsTools/toolGroups').ToolGroup[];
  bindings: ExternalToolBinding[];
}

/** An empty pool — the default when no external source is configured. */
export const EMPTY_EXTERNAL_TOOL_SNAPSHOT: ExternalToolSnapshot = {
  groups: [],
  bindings: [],
};
