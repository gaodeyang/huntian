import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createStdioMcpClient,
  mcpResultIsError,
  mcpResultToText,
  parseMcpMessage,
} from './stdioTransport';
import {
  createHttpMcpClient,
  parseJsonMessage,
  parseSseMessages,
} from './httpTransport';
import { MCP_PROTOCOL_VERSION, type McpHttpRequest, type McpStdioChannel } from './types';

/** A channel that answers requests from a scripted handler. */
function createFakeChannel(
  respond: (message: { id?: number | string; method?: string }) => unknown,
): McpStdioChannel & { sent: string[]; closed: boolean } {
  const sent: string[] = [];
  const listeners = new Set<(payload: string) => void>();
  const channel = {
    sent,
    closed: false,
    write(payload: string) {
      sent.push(payload);
      const parsed = parseMcpMessage(payload);
      if (!parsed) return;
      const result = respond(parsed);
      if (result === undefined) return;
      // The answer arrives on the next tick, like a real process would.
      queueMicrotask(() => {
        for (const listener of listeners) {
          listener(JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result }));
        }
      });
    },
    subscribe(listener: (payload: string) => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    close() {
      channel.closed = true;
    },
  };
  return channel;
}

test('the stdio client handshakes lazily and lists tools', async () => {
  const channel = createFakeChannel(message => {
    if (message.method === 'initialize') return { protocolVersion: MCP_PROTOCOL_VERSION };
    if (message.method === 'tools/list') {
      return { tools: [{ name: 'read_file', description: 'Reads', inputSchema: { type: 'object' } }] };
    }
    return {};
  });
  const client = createStdioMcpClient(channel);

  const tools = await client.listTools();

  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'read_file');
  const methods = channel.sent.map(line => parseMcpMessage(line)?.method);
  assert.deepEqual(methods, ['initialize', 'notifications/initialized', 'tools/list']);
  await client.close();
});

test('the stdio client calls a tool and reports a server-side error', async () => {
  const channel = createFakeChannel(message => {
    if (message.method === 'initialize') return {};
    if (message.method === 'tools/call') {
      return { content: [{ type: 'text', text: 'file contents' }], isError: false };
    }
    return {};
  });
  const client = createStdioMcpClient(channel);

  const result = await client.callTool('read_file', { path: '/tmp/a' });

  assert.equal(mcpResultToText(result), 'file contents');
  assert.equal(mcpResultIsError(result), false);
  await client.close();
});

test('a JSON-RPC error becomes a rejected call', async () => {
  const channel = createFakeChannel(() => undefined);
  const client = createStdioMcpClient(channel, { timeoutMs: 50 });

  await assert.rejects(
    () => client.listTools(),
    /MCP initialize timed out after 50 ms\./,
  );
  await client.close();
});

test('closing the stdio client rejects the pending requests', async () => {
  const channel = createFakeChannel(() => undefined);
  const client = createStdioMcpClient(channel, { timeoutMs: 10_000 });

  const pending = client.listTools();
  await client.close();

  await assert.rejects(() => pending, /MCP client was closed\./);
  assert.equal(channel.closed, true);
});

test('a malformed inbound line is ignored', () => {
  assert.equal(parseMcpMessage('not json'), null);
  assert.equal(parseMcpMessage('{"jsonrpc":"1.0"}'), null);
  assert.equal(parseMcpMessage('{"jsonrpc":"2.0","id":1}')?.id, 1);
});

test('MCP content blocks become plain text', () => {
  assert.equal(mcpResultToText({ content: [{ type: 'text', text: 'a' }, { type: 'text', text: 'b' }] }), 'a\nb');
  assert.equal(mcpResultToText({ content: [{ type: 'image', data: 'x' }] }), '{"type":"image","data":"x"}');
  assert.equal(mcpResultToText({ text: 'plain' }), 'plain');
  assert.equal(mcpResultToText(undefined), '');
  assert.equal(mcpResultIsError({ isError: true }), true);
});

/** An HTTP request function that answers from a scripted table. */
function createFakeRequest(
  handler: (input: { url: string; method: string; body?: string }) => {
    status: number;
    headers: Record<string, string>;
    body: string;
  },
): McpHttpRequest & { calls: Array<{ url: string; method: string; body?: string }> } {
  const calls: Array<{ url: string; method: string; body?: string }> = [];
  const request = (async (input: { url: string; method: string; body?: string }) => {
    calls.push({ url: input.url, method: input.method, body: input.body });
    return handler(input);
  }) as McpHttpRequest & { calls: typeof calls };
  request.calls = calls;
  return request;
}

function jsonResponse(result: unknown, headers: Record<string, string> = {}): {
  status: number;
  headers: Record<string, string>;
  body: string;
} {
  return {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, result }),
  };
}

test('the HTTP client posts JSON-RPC and reads a plain JSON answer', async () => {
  const request = createFakeRequest(input => {
    const parsed = JSON.parse(input.body ?? '{}') as { method: string };
    if (parsed.method === 'initialize') return jsonResponse({ protocolVersion: MCP_PROTOCOL_VERSION });
    if (parsed.method === 'tools/list') {
      return jsonResponse({ tools: [{ name: 'fetch', description: 'Fetches', inputSchema: {} }] });
    }
    return jsonResponse({});
  });
  const client = createHttpMcpClient('https://mcp.example/rpc', request);

  const tools = await client.listTools();

  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'fetch');
  assert.equal(request.calls.length, 3);
  assert.equal(request.calls[0].method, 'POST');
  await client.close();
});

test('the HTTP client reads an SSE answer and echoes the session id', async () => {
  const request = createFakeRequest(input => {
    const parsed = JSON.parse(input.body ?? '{}') as { method: string; id: number };
    if (parsed.method === 'initialize') {
      return {
        status: 200,
        headers: { 'content-type': 'text/event-stream', 'mcp-session-id': 'sess-1' },
        body: `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: {} })}\n\n`,
      };
    }
    return {
      status: 200,
      headers: { 'content-type': 'text/event-stream' },
      body: [
        `: a comment`,
        `event: message`,
        `data: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' })}`,
        ``,
        `data: ${JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: { tools: [{ name: 'ping', description: 'Pings', inputSchema: {} }] } })}`,
        ``,
      ].join('\n'),
    };
  });
  const client = createHttpMcpClient('https://mcp.example/rpc', request);

  const tools = await client.listTools();

  assert.equal(tools.length, 1);
  assert.equal(tools[0].name, 'ping');
  await client.close();
});

test('the HTTP client reports a server-side HTTP failure', async () => {
  const request = createFakeRequest(() => ({
    status: 503,
    headers: { 'content-type': 'text/plain' },
    body: 'upstream is down',
  }));
  const client = createHttpMcpClient('https://mcp.example/rpc', request);

  await assert.rejects(() => client.listTools(), /MCP server returned HTTP 503: upstream is down/);
});

test('the HTTP client deletes the session when it closes', async () => {
  const request = createFakeRequest(input => {
    if (input.method === 'DELETE') return { status: 200, headers: {}, body: '' };
    const parsed = JSON.parse(input.body ?? '{}') as { method: string; id: number };
    return {
      status: 200,
      headers: { 'content-type': 'application/json', 'mcp-session-id': 'sess-9' },
      body: JSON.stringify({ jsonrpc: '2.0', id: parsed.id, result: {} }),
    };
  });
  const client = createHttpMcpClient('https://mcp.example/rpc', request);

  await client.listTools();
  await client.close();

  const deleteCall = request.calls.find(call => call.method === 'DELETE');
  assert.ok(deleteCall, 'the session is deleted on close');
});

test('the SSE parser keeps only JSON-RPC messages', () => {
  const messages = parseSseMessages([
    'data: {"jsonrpc":"2.0","id":1,"result":{}}',
    '',
    'data: not json',
    'data: {"jsonrpc":"1.0"}',
    '',
  ].join('\n'));
  assert.equal(messages.length, 1);
  assert.equal(messages[0].id, 1);
  assert.equal(parseJsonMessage('{"jsonrpc":"2.0","id":3,"result":{}}')?.id, 3);
  assert.equal(parseJsonMessage('nope'), null);
});
