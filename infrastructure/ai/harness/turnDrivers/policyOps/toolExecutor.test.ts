import test from 'node:test';
import assert from 'node:assert/strict';

import { createToolRunner } from './toolExecutor';
import type { PolicyOpsToolsBundle } from './opsTools';
import { MiddlewareChain } from '../../middleware/chain';
import type { ActingContext, MiddlewareBase } from '../../middleware/types';

function bundleWith(execute: (args: Record<string, unknown>, options: unknown) => unknown): PolicyOpsToolsBundle {
  return {
    tools: {
      terminal_execute: { execute } as never,
    },
    toolsContext: {},
    specs: [],
    specByToolName: new Map([
      ['terminal_execute', { toolName: 'terminal_execute', capabilityId: 'terminal.execute', policy: { write: true }, inputShape: {} }],
    ]),
    declarations: [],
    buildTools: () => ({ terminal_execute: { execute } as never }),
    buildDeclarations: () => [],
    isKnownTool: (toolName: string) => toolName === 'terminal_execute',
    isToolEquipped: (toolName: string) => toolName === 'terminal_execute',
  } as unknown as PolicyOpsToolsBundle;
}

function captureMiddleware(seen: ActingContext[]): MiddlewareBase {
  return {
    name: 'capture',
    async onActing(ctx, next) {
      seen.push(ctx);
      return next();
    },
  };
}

function setup(execute: (args: Record<string, unknown>, options: unknown) => unknown = async () => 'done') {
  const seen: ActingContext[] = [];
  const runner = createToolRunner({
    chain: new MiddlewareChain([captureMiddleware(seen)]),
    toolsBundle: bundleWith(execute),
    signal: new AbortController().signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'confirm',
  });
  return { runner, seen };
}

test('runToolCall threads the plan grant key and spec policy into the acting context', async () => {
  const { runner, seen } = setup();
  const plan = { planId: 'plan-1', stepId: 's1', invocationHash: 'abc123' };
  const outcome = await runner.runToolCall(
    { toolCallId: 'call-1', toolName: 'terminal_execute', args: { command: 'uptime' }, plan },
    [],
    0,
  );

  assert.equal(outcome.isError, false);
  assert.deepEqual(outcome.output, { type: 'text', value: 'done' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0].call.plan, plan);
  assert.equal(seen[0].call.capabilityId, 'terminal.execute');
  assert.deepEqual(seen[0].call.policy, { write: true });
  assert.equal(seen[0].chatSessionId, 'chat-1');
});

test('model calls without a plan key leave the acting context plan-free', async () => {
  const { runner, seen } = setup();
  await runner.runToolCall({ toolCallId: 'call-1', toolName: 'terminal_execute', args: {} }, [], 3);
  assert.equal('plan' in seen[0].call, false);
  assert.equal(seen[0].stepNumber, 3);
});

test('malformed calls never reach the chain', async () => {
  const { runner, seen } = setup();
  const outcome = await runner.runToolCall(
    { toolCallId: 'call-1', toolName: 'terminal_execute', args: {}, malformed: true },
    [],
    1,
  );
  assert.equal(outcome.isError, true);
  assert.match(outcome.preview, /not valid JSON/);
  assert.equal(seen.length, 0);
});

test('unknown tools are rejected before the chain', async () => {
  const { runner, seen } = setup();
  const outcome = await runner.runToolCall({ toolCallId: 'call-1', toolName: 'nope', args: {} }, [], 1);
  assert.equal(outcome.isError, true);
  assert.match(outcome.preview, /Unknown tool "nope"/);
  assert.equal(seen.length, 0);
});

test('tool throws are normalized into error results', async () => {
  const { runner } = setup(async () => {
    throw new Error('ssh handshake failed');
  });
  const outcome = await runner.runToolCall({ toolCallId: 'call-1', toolName: 'terminal_execute', args: {} }, [], 1);
  assert.equal(outcome.isError, true);
  assert.match(outcome.preview, /ssh handshake failed/);
});

test('an aborted signal turns a throw into a cancellation', async () => {
  const controller = new AbortController();
  const runner = createToolRunner({
    chain: new MiddlewareChain([]),
    toolsBundle: bundleWith(async () => {
      controller.abort();
      throw new Error('interrupted');
    }),
    signal: controller.signal,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'confirm',
  });
  const outcome = await runner.runToolCall({ toolCallId: 'call-1', toolName: 'terminal_execute', args: {} }, [], 1);
  assert.equal(outcome.isError, true);
  assert.equal(outcome.preview, 'Tool call cancelled.');
});

test('async-iterable tool results drain to the last chunk', async () => {
  const { runner } = setup(() => (async function* chunks() {
    yield 'first';
    yield 'last';
  }()));
  const outcome = await runner.runToolCall({ toolCallId: 'call-1', toolName: 'terminal_execute', args: {} }, [], 1);
  assert.deepEqual(outcome.output, { type: 'text', value: 'last' });
});

test('toolNameForCapability reverse-maps the catalog and reports misses', () => {
  const { runner } = setup();
  assert.equal(runner.toolNameForCapability('terminal.execute'), 'terminal_execute');
  assert.equal(runner.toolNameForCapability('vault.list'), undefined);
});
