/**
 * The MCP stdio transport (docs/huntian/spec.md §8.1).
 *
 * MCP over stdio is JSON-RPC 2.0 with one message per line on the child's
 * stdin/stdout. This module owns the *session* — the initialize handshake,
 * the request/response correlation and the tool calls — and nothing about
 * processes: the byte pipe arrives as an `McpStdioChannel`, so the session
 * is unit-testable without spawning anything.
 *
 * The handshake is lazy: a server that never gets a tool call is never
 * initialized, which keeps a dead server from costing a handshake timeout on
 * every turn.
 */

import {
  MCP_CLIENT_INFO,
  MCP_PROTOCOL_VERSION,
  type McpClient,
  type McpStdioChannel,
  type McpToolDescriptor,
  type McpJsonRpcMessage,
} from './types';

export interface StdioMcpClientOptions {
  /** Per-request timeout in milliseconds. Default 30 s. */
  timeoutMs?: number;
  /** Reported to the server during initialize. */
  clientInfo?: { name: string; version: string };
}

const DEFAULT_TIMEOUT_MS = 30_000;

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (reason: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  method: string;
}

/** Parses one inbound line into a JSON-RPC message; null when it is not one. */
export function parseMcpMessage(line: string): McpJsonRpcMessage | null {
  const trimmed = line.trim();
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const message = parsed as McpJsonRpcMessage;
    if (message.jsonrpc !== '2.0') return null;
    return message;
  } catch {
    return null;
  }
}

/** MCP returns content blocks; the agent needs plain text. */
export function mcpResultToText(result: unknown): string {
  if (result === null || result === undefined) return '';
  if (typeof result === 'string') return result;
  if (typeof result !== 'object') return String(result);
  const content = (result as { content?: unknown }).content;
  if (!Array.isArray(content)) {
    const text = (result as { text?: unknown }).text;
    return typeof text === 'string' ? text : JSON.stringify(result);
  }
  const parts: string[] = [];
  for (const block of content) {
    if (!block || typeof block !== 'object') continue;
    const typed = block as { type?: string; text?: string };
    if (typed.type === 'text' && typeof typed.text === 'string') {
      parts.push(typed.text);
    } else {
      parts.push(JSON.stringify(block));
    }
  }
  return parts.join('\n');
}

/** True when the MCP result reports a tool-level error. */
export function mcpResultIsError(result: unknown): boolean {
  if (!result || typeof result !== 'object') return false;
  return (result as { isError?: unknown }).isError === true;
}

export function createStdioMcpClient(
  channel: McpStdioChannel,
  options: StdioMcpClientOptions = {},
): McpClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clientInfo = options.clientInfo ?? MCP_CLIENT_INFO;
  const pending = new Map<number, PendingRequest>();
  let nextId = 1;
  let initialized = false;
  let initializing: Promise<void> | undefined;
  let closed = false;

  const unsubscribe = channel.subscribe(line => {
    const message = parseMcpMessage(line);
    if (!message || message.id === undefined) return; // a notification
    const entry = pending.get(Number(message.id));
    if (!entry) return;
    pending.delete(Number(message.id));
    clearTimeout(entry.timer);
    if (message.error) {
      entry.reject(new Error(`MCP ${entry.method} failed: ${message.error.message}`));
      return;
    }
    entry.resolve(message.result);
  });

  const send = (payload: unknown): void => {
    if (closed) throw new Error('The MCP client is closed.');
    void channel.write(`${JSON.stringify(payload)}\n`);
  };

  const request = (method: string, params?: unknown): Promise<unknown> => {
    if (closed) return Promise.reject(new Error('The MCP client is closed.'));
    const id = nextId;
    nextId += 1;
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`MCP ${method} timed out after ${timeoutMs} ms.`));
      }, timeoutMs);
      pending.set(id, { resolve, reject, timer, method });
      try {
        send({ jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) });
      } catch (error) {
        pending.delete(id);
        clearTimeout(timer);
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  const notify = (method: string, params?: unknown): void => {
    send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  };

  const initialize = async (): Promise<void> => {
    if (initialized) return;
    if (!initializing) {
      initializing = (async () => {
        await request('initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo,
        });
        notify('notifications/initialized');
        initialized = true;
      })().finally(() => {
        initializing = undefined;
      });
    }
    await initializing;
  };

  const listTools = async (): Promise<McpToolDescriptor[]> => {
    await initialize();
    const result = await request('tools/list');
    const tools = (result as { tools?: unknown })?.tools;
    if (!Array.isArray(tools)) return [];
    return tools.filter((tool): tool is McpToolDescriptor =>
      !!tool && typeof tool === 'object' && typeof (tool as { name?: unknown }).name === 'string');
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    await initialize();
    return request('tools/call', { name, arguments: args });
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    unsubscribe();
    for (const entry of pending.values()) {
      clearTimeout(entry.timer);
      entry.reject(new Error('The MCP client was closed.'));
    }
    pending.clear();
    await channel.close();
  };

  return { listTools, callTool, close };
}
