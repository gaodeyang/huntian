/**
 * The MCP tool pool (docs/huntian/spec.md §8.1).
 *
 * One pool per chat session. It owns the *connections* to the registered MCP
 * servers — a stdio server's child process and an HTTP server's session — and
 * turns whatever it finds into the external tool snapshot the agent's tool
 * pool consumes (spec.md §6: external tools join an `external` group).
 *
 * Two rules from the spec shape the behaviour:
 *
 * 1. An unreachable server still contributes its tools. The last successful
 *    `tools/list` is cached on disk (`mcp/cache/<server>/tools.json`), so a
 *    cold start against a dead server registers the cached tools badged as
 *    stale rather than silently dropping them.
 * 2. Being "from an MCP server" grants nothing. Every tool goes through the
 *    permission engine like any other call, and the default self-check is the
 *    conservative one (§2.1).
 *
 * The pool never holds a credential: the registry stores `secretRef` handles
 * and the main process resolves them when it spawns the child or builds the
 * request headers.
 */

import type { ExternalToolBinding, ExternalToolSnapshot } from '../externalTools/types';
import { aggregateExternalTools, type ExternalToolDescriptor } from './toolAggregator';
import { createHttpMcpClient } from './httpTransport';
import { createStdioMcpClient, mcpResultIsError, mcpResultToText } from './stdioTransport';
import {
  mcpGroupId,
  type McpClient,
  type McpHttpRequest,
  type McpStdioChannel,
  type McpToolDescriptor,
} from './types';

/** One MCP server registration as the bridge hands it over. */
export interface McpServerConfig {
  name: string;
  transport: 'stdio' | 'http';
  command?: string;
  args?: string[];
  env?: Record<string, string | { secretRef: string }>;
  url?: string;
  headers?: Record<string, string | { secretRef: string }>;
  enabled?: boolean;
}

/** The cached tool list for one server. */
export interface McpToolCacheEntry {
  fetchedAt: number;
  tools: Array<{
    name: string;
    description?: string;
    inputSchema?: unknown;
    annotations?: Record<string, unknown>;
  }>;
}

/**
 * The bridge surface the pool needs. It is an interface rather than the
 * global `HuntianBridge` so the pool can be tested without Electron.
 */
export interface McpPoolBridge {
  listServers(): Promise<McpServerConfig[]>;
  readToolCache(serverName: string): Promise<McpToolCacheEntry | null>;
  writeToolCache(serverName: string, tools: McpToolCacheEntry['tools']): Promise<void>;
  openStdio(serverName: string): Promise<{ ok: boolean; handle?: string; error?: string }>;
  closeStdio(handle: string): Promise<void>;
  stdioWrite(handle: string, payload: string): boolean;
  stdioSubscribe(handle: string, listener: (line: string) => void): () => void;
  stdioClose(handle: string): boolean;
  httpRequest(
    serverName: string,
    request: { url: string; method: 'POST' | 'GET' | 'DELETE'; headers: Record<string, string>; body?: string },
  ): Promise<{ ok: boolean; status?: number; headers?: Record<string, string>; body?: string; error?: string }>;
}

/** The state of one registered server, as the pool sees it. */
export interface McpServerStatus {
  name: string;
  transport: 'stdio' | 'http';
  /** True when the server answered the tool list. */
  connected: boolean;
  /** True when the tools came from the cache instead of the server. */
  stale: boolean;
  toolCount: number;
  /** Why the server is not connected. */
  error?: string;
}

export interface McpToolPool {
  readonly chatSessionId: string;
  /**
   * Discovers the tools of every enabled server and rebuilds the snapshot.
   * A server that fails is served from its cache; a server with neither a
   * live connection nor a cache is left out of the pool.
   */
  refresh(): Promise<ExternalToolSnapshot>;
  /** The last snapshot; empty until the first refresh resolves. */
  snapshot(): ExternalToolSnapshot;
  /** The per-server status, for diagnostics and the activity panel. */
  status(): McpServerStatus[];
  /** Closes every connection this pool opened. */
  close(): Promise<void>;
}

interface ServerState {
  config: McpServerConfig;
  client?: McpClient;
  handle?: string;
  tools: McpToolDescriptor[];
  stale: boolean;
  error?: string;
}

const EMPTY_SNAPSHOT: ExternalToolSnapshot = { groups: [], bindings: [] };

/** Converts a cached tool entry back into a descriptor. */
function cachedToolToDescriptor(entry: McpToolCacheEntry['tools'][number]): McpToolDescriptor {
  return {
    name: entry.name,
    description: typeof entry.description === 'string' ? entry.description : '',
    inputSchema: entry.inputSchema ?? { type: 'object', properties: {} },
    ...(entry.annotations ? { annotations: entry.annotations as McpToolDescriptor['annotations'] } : {}),
  };
}

/** The descriptor list a cache holds, in the shape the aggregator wants. */
function toCacheTools(tools: readonly McpToolDescriptor[]): McpToolCacheEntry['tools'] {
  return tools.map(tool => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    ...(tool.annotations ? { annotations: { ...tool.annotations } } : {}),
  }));
}

export interface McpToolPoolOptions {
  bridge: McpPoolBridge;
  /** Per-request timeout in milliseconds. Default 30 s. */
  timeoutMs?: number;
  /** Notified when a server's state changes (for the activity panel). */
  onStatus?: (status: McpServerStatus[]) => void;
}

export function createMcpToolPool(
  chatSessionId: string,
  options: McpToolPoolOptions,
): McpToolPool {
  const { bridge, timeoutMs, onStatus } = options;
  const servers = new Map<string, ServerState>();
  let current: ExternalToolSnapshot = EMPTY_SNAPSHOT;

  const buildHttpRequest = (serverName: string): McpHttpRequest => async input => {
    const response = await bridge.httpRequest(serverName, {
      url: input.url,
      method: input.method,
      headers: input.headers,
      ...(input.body !== undefined ? { body: input.body } : {}),
    });
    if (!response.ok) {
      throw new Error(response.error ?? `The MCP request to "${serverName}" failed.`);
    }
    return {
      status: response.status ?? 0,
      headers: response.headers ?? {},
      body: response.body ?? '',
    };
  };

  /** Opens a connection to one server and lists its tools. */
  async function connect(state: ServerState): Promise<void> {
    const config = state.config;
    if (config.transport === 'stdio') {
      const opened = await bridge.openStdio(config.name);
      if (!opened.ok || !opened.handle) {
        throw new Error(opened.error ?? `The MCP server "${config.name}" could not be started.`);
      }
      state.handle = opened.handle;
      const channel: McpStdioChannel = {
        write: (payload: string) => {
          bridge.stdioWrite(opened.handle as string, payload);
        },
        subscribe: (listener: (payload: string) => void) =>
          bridge.stdioSubscribe(opened.handle as string, listener),
        close: () => {
          bridge.stdioClose(opened.handle as string);
        },
      };
      state.client = createStdioMcpClient(channel, timeoutMs ? { timeoutMs } : {});
      state.tools = await state.client.listTools();
      return;
    }
    if (!config.url) {
      throw new Error(`The MCP server "${config.name}" has no URL.`);
    }
    state.client = createHttpMcpClient(
      config.url,
      buildHttpRequest(config.name),
      timeoutMs ? { timeoutMs } : {},
    );
    state.tools = await state.client.listTools();
  }

  async function disconnect(state: ServerState): Promise<void> {
    if (state.client) {
      try {
        await state.client.close();
      } catch {
        // A server that is already gone needs no goodbye.
      }
    }
    if (state.handle) {
      await bridge.closeStdio(state.handle).catch(() => {});
    }
    state.client = undefined;
    state.handle = undefined;
  }

  /** The tools a failed server contributes from its cache. */
  async function cachedTools(serverName: string): Promise<McpToolDescriptor[]> {
    const cache = await bridge.readToolCache(serverName).catch(() => null);
    if (!cache || !Array.isArray(cache.tools) || cache.tools.length === 0) return [];
    return cache.tools
      .filter(entry => entry && typeof entry.name === 'string')
      .map(cachedToolToDescriptor);
  }

  const statusList = (): McpServerStatus[] =>
    [...servers.values()].map(state => ({
      name: state.config.name,
      transport: state.config.transport,
      connected: state.client !== undefined,
      stale: state.stale,
      toolCount: state.tools.length,
      ...(state.error ? { error: state.error } : {}),
    }));

  const refresh = async (): Promise<ExternalToolSnapshot> => {
    let configs: McpServerConfig[] = [];
    try {
      configs = await bridge.listServers();
    } catch {
      configs = [];
    }
    const enabled = configs.filter(config => config.enabled !== false);

    // A server that is no longer registered must not keep its child process.
    const wanted = new Set(enabled.map(config => config.name));
    for (const [name, state] of [...servers.entries()]) {
      if (wanted.has(name)) continue;
      await disconnect(state);
      servers.delete(name);
    }

    for (const config of enabled) {
      const previous = servers.get(config.name);
      const unchanged =
        previous
        && previous.config.transport === config.transport
        && previous.config.command === config.command
        && previous.config.url === config.url;
      if (unchanged && previous.client) {
        // Keep the live connection; only refresh the tool list.
        try {
          previous.tools = await previous.client.listTools();
          previous.stale = false;
          previous.error = undefined;
        } catch (error) {
          previous.stale = true;
          previous.error = error instanceof Error ? error.message : String(error);
        }
        continue;
      }
      if (previous) await disconnect(previous);
      const state: ServerState = { config, tools: [], stale: false };
      servers.set(config.name, state);
      try {
        await connect(state);
        state.stale = false;
        state.error = undefined;
        await bridge.writeToolCache(config.name, toCacheTools(state.tools)).catch(() => {});
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        state.error = message;
        const cached = await cachedTools(config.name);
        if (cached.length === 0) {
          // No live server and no cache: the server contributes nothing.
          await disconnect(state);
          state.tools = [];
          state.stale = false;
          continue;
        }
        state.tools = cached;
        state.stale = true;
      }
    }

    const descriptors: ExternalToolDescriptor[] = [];
    for (const state of servers.values()) {
      const source = {
        groupId: mcpGroupId(state.config.name),
        label: `MCP: ${state.config.name}`,
        scope: 'mcp' as const,
        sourceName: state.config.name,
        stale: state.stale,
      };
      for (const tool of state.tools) {
        descriptors.push({
          source,
          toolName: tool.name,
          description: tool.description ?? '',
          inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
          // A server that does not declare the tool read-only is assumed to
          // be able to write: the conservative self-check then asks first.
          readOnly: tool.annotations?.readOnlyHint === true,
        });
      }
    }

    const { groups, registrations } = aggregateExternalTools(descriptors);
    const bindings: ExternalToolBinding[] = registrations.map(registration => ({
      ...registration,
      execute: async (args: Record<string, unknown>): Promise<string> => {
        const state = servers.get(registration.sourceName);
        if (!state) return `The MCP server "${registration.sourceName}" is no longer registered.`;
        if (!state.client) {
          // A stale server may have come back; try once before giving up.
          try {
            await connect(state);
            state.stale = false;
            state.error = undefined;
          } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            state.error = message;
            return `The MCP server "${registration.sourceName}" is unreachable: ${message}`;
          }
        }
        try {
          const result = await state.client!.callTool(registration.remoteName, args ?? {});
          const text = mcpResultToText(result);
          if (mcpResultIsError(result)) {
            return text || `The MCP tool "${registration.remoteName}" failed.`;
          }
          return text;
        } catch (error) {
          return error instanceof Error ? error.message : String(error);
        }
      },
    }));

    current = { groups, bindings };
    onStatus?.(statusList());
    return current;
  };

  return {
    chatSessionId,
    refresh,
    snapshot: () => current,
    status: statusList,
    close: async () => {
      for (const state of [...servers.values()]) await disconnect(state);
      servers.clear();
      current = EMPTY_SNAPSHOT;
    },
  };
}

/**
 * The optional bridge surface the pool needs.
 *
 * Every method is optional: a build without the MCP preload surface degrades
 * to an empty pool instead of failing the turn.
 */
export interface McpBridgeSurface {
  huntianMcpListServers?: () => Promise<{ ok: boolean; servers?: McpServerConfig[]; error?: string }>;
  huntianMcpReadToolCache?: (serverName: string) => Promise<{ ok: boolean; cache?: McpToolCacheEntry | null; error?: string }>;
  huntianMcpWriteToolCache?: (serverName: string, tools: McpToolCacheEntry['tools']) => Promise<{ ok: boolean; error?: string }>;
  huntianMcpOpenStdio?: (serverName: string) => Promise<{ ok: boolean; handle?: string; error?: string }>;
  huntianMcpCloseStdio?: (handle: string) => Promise<{ ok: boolean; error?: string }>;
  huntianMcpStdioWrite?: (handle: string, payload: unknown) => boolean;
  huntianMcpStdioSubscribe?: (handle: string, listener: (line: string) => void) => () => void;
  huntianMcpStdioClose?: (handle: string) => boolean;
  huntianMcpHttpRequest?: (
    serverName: string,
    request: { url: string; method: 'POST' | 'GET' | 'DELETE'; headers: Record<string, string>; body?: string },
  ) => Promise<{ ok: boolean; status?: number; headers?: Record<string, string>; body?: string; error?: string }>;
}

/**
 * Adapts the preload surface to the pool's bridge interface.
 * Returns undefined when the surface is missing, so the caller can skip the
 * pool entirely.
 */
export function createBridgeMcpPoolBridge(
  bridge: McpBridgeSurface | undefined,
): McpPoolBridge | undefined {
  if (!bridge?.huntianMcpListServers) return undefined;
  const surface = bridge;
  return {
    async listServers() {
      const result = await surface.huntianMcpListServers!();
      return result.ok ? (result.servers ?? []) : [];
    },
    async readToolCache(serverName) {
      const result = await surface.huntianMcpReadToolCache?.(serverName);
      if (!result?.ok) return null;
      return result.cache ?? null;
    },
    async writeToolCache(serverName, tools) {
      await surface.huntianMcpWriteToolCache?.(serverName, tools);
    },
    async openStdio(serverName) {
      const result = await surface.huntianMcpOpenStdio?.(serverName);
      if (!result) return { ok: false, error: 'The MCP stdio transport is unavailable.' };
      return result;
    },
    async closeStdio(handle) {
      await surface.huntianMcpCloseStdio?.(handle);
    },
    stdioWrite(handle, payload) {
      return surface.huntianMcpStdioWrite?.(handle, payload) ?? false;
    },
    stdioSubscribe(handle, listener) {
      return surface.huntianMcpStdioSubscribe?.(handle, listener) ?? (() => {});
    },
    stdioClose(handle) {
      return surface.huntianMcpStdioClose?.(handle) ?? false;
    },
    async httpRequest(serverName, request) {
      const result = await surface.huntianMcpHttpRequest?.(serverName, request);
      if (!result) return { ok: false, error: 'The MCP HTTP transport is unavailable.' };
      return result;
    },
  };
}

/** One pool per chat session, so a stdio child survives across turns. */
const pools = new Map<string, McpToolPool>();

/** One pool per chat session, so a stdio child survives across turns. */
export function getMcpToolPool(
  chatSessionId: string,
  options: McpToolPoolOptions,
): McpToolPool {
  const existing = pools.get(chatSessionId);
  if (existing) return existing;
  const pool = createMcpToolPool(chatSessionId, options);
  pools.set(chatSessionId, pool);
  return pool;
}

export function forgetMcpToolPool(chatSessionId: string): void {
  const pool = pools.get(chatSessionId);
  pools.delete(chatSessionId);
  void pool?.close();
}

export function _resetMcpToolPoolsForTests(): void {
  for (const pool of pools.values()) void pool.close();
  pools.clear();
}
