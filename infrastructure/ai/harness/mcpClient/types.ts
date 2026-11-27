/**
 * MCP client contracts (docs/huntian/spec.md §8.1).
 *
 * The app ships an MCP *server* today (`electron/mcp/`); this is the other
 * side — the agent reaching an external MCP server's tools.
 *
 * The protocol lives in the renderer so it is typed and unit-testable. The
 * main process owns what the renderer must not hold: the child process and
 * the credentials. A stdio server is therefore reached through a byte
 * channel the main process pumps; an HTTP server is reached through a
 * request function that resolves `secretRef` headers in main.
 *
 * Credentials are never stored here: `env` and `headers` values are either a
 * literal (for a non-secret value) or a `{ secretRef }` handle the main
 * process resolves against the encrypted vault at spawn/request time.
 */

import { externalCapabilityId } from '../externalTools/naming';

export interface McpSecretRef {
  secretRef: string;
}
export type McpConfigValue = string | McpSecretRef;

export interface McpClientConfig {
  /** Stable name; also the external tool-group id (`mcp:<name>`). */
  name: string;
  transport: 'stdio' | 'http';
  /** stdio: the executable. */
  command?: string;
  /** stdio: the arguments. */
  args?: string[];
  /** stdio: environment overrides. */
  env?: Record<string, McpConfigValue>;
  /** http: the MCP endpoint. */
  url?: string;
  /** http: extra headers. */
  headers?: Record<string, McpConfigValue>;
}

/**
 * The MCP tool annotations. A server may hint that a tool only reads
 * (`readOnlyHint`); everything else is assumed to be able to write, because
 * the conservative self-check (§2.1) must err towards asking.
 */
export interface McpToolAnnotations {
  title?: string;
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

export interface McpToolDescriptor {
  name: string;
  description: string;
  inputSchema: unknown;
  annotations?: McpToolAnnotations;
}

export interface McpClient {
  listTools(): Promise<McpToolDescriptor[]>;
  callTool(name: string, args: Record<string, unknown>): Promise<unknown>;
  close(): Promise<void>;
}

/**
 * The byte pipe to a stdio MCP server. The main process spawns the child and
 * forwards lines in both directions; nothing here knows about processes.
 */
export interface McpStdioChannel {
  /** Sends one JSON-RPC message. The transport appends the newline. */
  write(payload: string): void | Promise<void>;
  /** Subscribes to inbound messages; returns the unsubscribe function. */
  subscribe(listener: (payload: string) => void): () => void;
  close(): void | Promise<void>;
}

/**
 * The HTTP transport's request function. The renderer supplies a
 * bridge-backed implementation so `secretRef` headers never leave main.
 */
export interface McpHttpRequest {
  (input: {
    url: string;
    method: 'POST' | 'GET' | 'DELETE';
    headers: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  }): Promise<{
    status: number;
    headers: Record<string, string>;
    body: string;
  }>;
}

/** The JSON-RPC envelope every MCP message uses. */
export interface McpJsonRpcMessage {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

/** The MCP revision this client negotiates. */
export const MCP_PROTOCOL_VERSION = '2025-06-18';

export const MCP_CLIENT_INFO = {
  name: 'huntian',
  version: '1',
} as const;

/** Descriptions longer than this are truncated — a tool blurb is not a document. */
export const MCP_DESCRIPTION_MAX_CHARS = 400;

/**
 * The capability id an external tool gets. It is not a catalog capability:
 * it only exists so the tool can live in an external group and be named in
 * permission rules.
 */
export function mcpCapabilityId(serverName: string, toolName: string): string {
  return externalCapabilityId('mcp', serverName, toolName);
}

/** The external tool-group id for one MCP server. */
export function mcpGroupId(serverName: string): string {
  return `mcp:${serverName}`;
}
