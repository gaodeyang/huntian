/**
 * The MCP HTTP transport (docs/huntian/spec.md §8.1).
 *
 * MCP over HTTP is JSON-RPC 2.0 posted to the server's endpoint. The server
 * may answer with a plain JSON body or with an SSE stream (`text/event-stream`);
 * both are handled. The session id the server hands out in `Mcp-Session-Id`
 * is echoed on every later request.
 *
 * The request function is injected: the renderer passes a bridge-backed one
 * so `secretRef` headers are resolved in the main process and never reach
 * the renderer's memory.
 */

import {
  MCP_CLIENT_INFO,
  MCP_PROTOCOL_VERSION,
  type McpClient,
  type McpHttpRequest,
  type McpToolDescriptor,
  type McpJsonRpcMessage,
} from './types';

export interface HttpMcpClientOptions {
  /** Per-request timeout in milliseconds. Default 30 s. */
  timeoutMs?: number;
  clientInfo?: { name: string; version: string };
  /** Extra headers sent with every request. */
  headers?: Record<string, string>;
}

const DEFAULT_TIMEOUT_MS = 30_000;

/**
 * Extracts the JSON-RPC messages from an SSE body. The stream carries one
 * `data:` line per message; comments (`:` lines) and the `event:` field are
 * ignored.
 */
export function parseSseMessages(body: string): McpJsonRpcMessage[] {
  const messages: McpJsonRpcMessage[] = [];
  for (const block of body.split(/\r?\n\r?\n/)) {
    const data = block
      .split(/\r?\n/)
      .filter(line => line.startsWith('data:'))
      .map(line => line.slice(5).trimStart())
      .join('\n');
    if (!data) continue;
    try {
      const parsed = JSON.parse(data) as unknown;
      if (parsed && typeof parsed === 'object' && (parsed as McpJsonRpcMessage).jsonrpc === '2.0') {
        messages.push(parsed as McpJsonRpcMessage);
      }
    } catch {
      // A malformed event must not take the whole response down.
    }
  }
  return messages;
}

/** Parses a plain JSON body into one JSON-RPC message, or null. */
export function parseJsonMessage(body: string): McpJsonRpcMessage | null {
  const trimmed = body.trim();
  if (!trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed) as unknown;
    if (!parsed || typeof parsed !== 'object') return null;
    const message = parsed as McpJsonRpcMessage;
    return message.jsonrpc === '2.0' ? message : null;
  } catch {
    return null;
  }
}

export function createHttpMcpClient(
  url: string,
  request: McpHttpRequest,
  options: HttpMcpClientOptions = {},
): McpClient {
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const clientInfo = options.clientInfo ?? MCP_CLIENT_INFO;
  let nextId = 1;
  let sessionId: string | undefined;
  let initialized = false;
  let initializing: Promise<void> | undefined;
  let closed = false;

  const post = async (payload: unknown): Promise<McpJsonRpcMessage> => {
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      const response = await Promise.race([
        request({
          url,
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            accept: 'application/json, text/event-stream',
            ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
            ...(options.headers ?? {}),
          },
          body: JSON.stringify(payload),
          signal: controller.signal,
        }),
        // The bridge-backed request cannot be cancelled, so the timeout has to
        // reject on its own — otherwise a hung server parks the turn forever.
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => {
            controller.abort();
            reject(new Error(`MCP request timed out after ${timeoutMs} ms.`));
          }, timeoutMs);
        }),
      ]);
      const returnedSession = response.headers['mcp-session-id'];
      if (returnedSession) sessionId = returnedSession;
      if (response.status >= 400) {
        throw new Error(`MCP server returned HTTP ${response.status}: ${response.body.slice(0, 200)}`);
      }
      const contentType = response.headers['content-type'] ?? '';
      const messages = contentType.includes('text/event-stream')
        ? parseSseMessages(response.body)
        : [parseJsonMessage(response.body)].filter((message): message is McpJsonRpcMessage => message !== null);
      if (messages.length === 0) {
        throw new Error('The MCP server returned no JSON-RPC message.');
      }
      // A stream may carry notifications before the response; take the one
      // that answers this id.
      return messages.find(message => message.id !== undefined) ?? messages[messages.length - 1];
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const rpc = async (method: string, params?: unknown): Promise<unknown> => {
    if (closed) throw new Error('The MCP client is closed.');
    const id = nextId;
    nextId += 1;
    const message = await post({
      jsonrpc: '2.0',
      id,
      method,
      ...(params !== undefined ? { params } : {}),
    });
    if (message.error) {
      throw new Error(`MCP ${method} failed: ${message.error.message}`);
    }
    return message.result;
  };

  const notify = async (method: string, params?: unknown): Promise<void> => {
    if (closed) throw new Error('The MCP client is closed.');
    await post({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  };

  const initialize = async (): Promise<void> => {
    if (initialized) return;
    if (!initializing) {
      initializing = (async () => {
        await rpc('initialize', {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: {},
          clientInfo,
        });
        await notify('notifications/initialized');
        initialized = true;
      })().finally(() => {
        initializing = undefined;
      });
    }
    await initializing;
  };

  const listTools = async (): Promise<McpToolDescriptor[]> => {
    await initialize();
    const result = await rpc('tools/list');
    const tools = (result as { tools?: unknown })?.tools;
    if (!Array.isArray(tools)) return [];
    return tools.filter((tool): tool is McpToolDescriptor =>
      !!tool && typeof tool === 'object' && typeof (tool as { name?: unknown }).name === 'string');
  };

  const callTool = async (name: string, args: Record<string, unknown>): Promise<unknown> => {
    await initialize();
    return rpc('tools/call', { name, arguments: args });
  };

  const close = async (): Promise<void> => {
    if (closed) return;
    closed = true;
    if (sessionId) {
      try {
        await request({
          url,
          method: 'DELETE',
          headers: { 'mcp-session-id': sessionId, ...(options.headers ?? {}) },
        });
      } catch {
        // A server that does not implement session deletion is not an error.
      }
    }
  };

  return { listTools, callTool, close };
}
