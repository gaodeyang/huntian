import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage } from 'ai';

import {
  buildCallOptions,
  buildV4SystemMessages,
  convertModelMessagesToV4Prompt,
  mapV4Usage,
  normalizeFileData,
} from './modelAdapter';

test('normalizeFileData tags bare shorthands into the V4 union', () => {
  const url = new URL('https://example.com/file.png');
  assert.deepEqual(normalizeFileData(url), { type: 'url', url });

  const tagged = { type: 'data', data: 'base64==' };
  assert.equal(normalizeFileData(tagged), tagged);

  const reference = { openai: 'file-abc' };
  assert.deepEqual(normalizeFileData(reference), { type: 'reference', reference });

  assert.deepEqual(normalizeFileData('base64=='), { type: 'data', data: 'base64==' });

  const bytes = new Uint8Array([1, 2, 3]);
  assert.deepEqual(normalizeFileData(bytes), { type: 'data', data: bytes });

  const buffer = new ArrayBuffer(2);
  const normalized = normalizeFileData(buffer) as { type: 'data'; data: Uint8Array };
  assert.equal(normalized.type, 'data');
  assert.ok(normalized.data instanceof Uint8Array);
  assert.equal(normalized.data.length, 2);
});

test('buildV4SystemMessages handles strings and message arrays', () => {
  assert.deepEqual(buildV4SystemMessages('sys'), [{ role: 'system', content: 'sys' }]);
  assert.deepEqual(buildV4SystemMessages(''), []);
  assert.deepEqual(
    buildV4SystemMessages([
      { role: 'system', content: 'a', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } },
      { role: 'system', content: 'b' },
    ]),
    [
      { role: 'system', content: 'a', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } },
      { role: 'system', content: 'b' },
    ],
  );
});

test('user messages convert string, text, image, and file parts', () => {
  const messages: ModelMessage[] = [
    { role: 'user', content: 'plain' },
    {
      role: 'user',
      content: [
        { type: 'text', text: 'look', providerOptions: { openai: { foo: 'bar' } } },
        { type: 'image', image: 'img-base64', mediaType: 'image/png' } as never,
        { type: 'file', data: new URL('https://example.com/a.pdf'), mediaType: 'application/pdf', filename: 'a.pdf' },
        { type: 'unknown-part' } as never,
      ],
    },
  ];
  const prompt = convertModelMessagesToV4Prompt(messages);
  assert.equal(prompt.length, 2);

  const plain = prompt[0] as unknown as { role: 'user'; content: Array<Record<string, unknown>> };
  assert.deepEqual(plain.content, [{ type: 'text', text: 'plain' }]);

  const rich = prompt[1] as unknown as { role: 'user'; content: Array<Record<string, unknown>> };
  assert.equal(rich.content.length, 3);
  assert.deepEqual(rich.content[0], { type: 'text', text: 'look', providerOptions: { openai: { foo: 'bar' } } });
  // Deprecated image parts become file parts.
  assert.equal(rich.content[1].type, 'file');
  assert.deepEqual((rich.content[1].data as Record<string, unknown>), { type: 'data', data: 'img-base64' });
  assert.equal(rich.content[1].mediaType, 'image/png');
  assert.equal(rich.content[2].type, 'file');
  assert.equal((rich.content[2].data as { type: string }).type, 'url');
  assert.equal(rich.content[2].filename, 'a.pdf');
});

test('assistant tool-call parts pass parsed input through unchanged', () => {
  const input = { command: 'ls', nested: { a: [1, 2] } };
  const messages: ModelMessage[] = [{
    role: 'assistant',
    content: [
      { type: 'reasoning', text: 'hmm', providerOptions: { openai: { itemId: 'rs_1' } } },
      { type: 'tool-call', toolCallId: 'c1', toolName: 'terminal_execute', input },
      { type: 'tool-approval-request' } as never,
    ],
  }];
  const prompt = convertModelMessagesToV4Prompt(messages);
  const assistant = prompt[0] as unknown as { role: 'assistant'; content: Array<Record<string, unknown>> };
  assert.equal(assistant.content.length, 2);
  assert.deepEqual(assistant.content[0], {
    type: 'reasoning',
    text: 'hmm',
    providerOptions: { openai: { itemId: 'rs_1' } },
  });
  assert.deepEqual(assistant.content[1], {
    type: 'tool-call',
    toolCallId: 'c1',
    toolName: 'terminal_execute',
    input,
  });
});

test('tool messages convert results and approval responses', () => {
  const messages: ModelMessage[] = [{
    role: 'tool',
    content: [
      {
        type: 'tool-result',
        toolCallId: 'c1',
        toolName: 'terminal_execute',
        output: { type: 'text', value: 'ok' },
      },
      { type: 'tool-approval-response', approvalId: 'a1', approved: true, reason: 'fine' },
      { type: 'something-else' } as never,
    ],
  }];
  const prompt = convertModelMessagesToV4Prompt(messages);
  const tool = prompt[0] as unknown as { role: 'tool'; content: Array<Record<string, unknown>> };
  assert.equal(tool.content.length, 2);
  assert.deepEqual(tool.content[0], {
    type: 'tool-result',
    toolCallId: 'c1',
    toolName: 'terminal_execute',
    output: { type: 'text', value: 'ok' },
  });
  assert.deepEqual(tool.content[1], {
    type: 'tool-approval-response',
    approvalId: 'a1',
    approved: true,
    reason: 'fine',
  });
});

test('message-level providerOptions survive conversion', () => {
  const messages: ModelMessage[] = [
    { role: 'system', content: 'sys', providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } },
    { role: 'user', content: 'hi', providerOptions: { openai: { store: false } } },
  ];
  const prompt = convertModelMessagesToV4Prompt(messages);
  assert.deepEqual((prompt[0] as { providerOptions?: unknown }).providerOptions, {
    anthropic: { cacheControl: { type: 'ephemeral' } },
  });
  assert.deepEqual((prompt[1] as { providerOptions?: unknown }).providerOptions, { openai: { store: false } });
});

test('mapV4Usage flattens the nested V4 structure and coalesces undefined leaves', () => {
  assert.deepEqual(
    mapV4Usage({
      inputTokens: { total: 100, noCache: 60, cacheRead: 40, cacheWrite: 0 },
      outputTokens: { total: 30, text: 22, reasoning: 8 },
    }),
    { promptTokens: 100, cachedPromptTokens: 40, completionTokens: 30, reasoningTokens: 8, totalTokens: 130 },
  );
  assert.deepEqual(
    mapV4Usage({
      inputTokens: { total: undefined, noCache: undefined, cacheRead: undefined, cacheWrite: undefined },
      outputTokens: { total: undefined, text: undefined, reasoning: undefined },
    }),
    { promptTokens: 0, cachedPromptTokens: undefined, completionTokens: 0, reasoningTokens: undefined, totalTokens: 0 },
  );
});

test('buildCallOptions wires prompt, tools, and sampling parameters', () => {
  const options = buildCallOptions({
    systemInstructions: 'sys',
    messages: [{ role: 'user', content: 'hi' }],
    tools: [{
      type: 'function',
      name: 'echo',
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
    }],
    maxOutputTokens: 1024,
    temperature: 0.5,
    providerOptions: { openai: { store: false } },
  });

  assert.equal(options.prompt.length, 2);
  assert.equal(options.prompt[0].role, 'system');
  assert.equal(options.prompt[1].role, 'user');
  assert.equal(options.tools?.length, 1);
  assert.deepEqual(options.toolChoice, { type: 'auto' });
  assert.equal(options.maxOutputTokens, 1024);
  assert.equal(options.temperature, 0.5);
  assert.deepEqual(options.providerOptions, { openai: { store: false } });
  assert.equal(options.includeRawChunks, true);
  assert.equal(options.abortSignal, undefined);
});

test('buildCallOptions omits toolChoice when no tools are declared', () => {
  const options = buildCallOptions({
    systemInstructions: '',
    messages: [{ role: 'user', content: 'hi' }],
  });
  assert.equal(options.prompt.length, 1);
  assert.equal(options.tools, undefined);
  assert.equal(options.toolChoice, undefined);
});
