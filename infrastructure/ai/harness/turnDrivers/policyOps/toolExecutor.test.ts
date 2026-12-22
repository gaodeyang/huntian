import test from 'node:test';
import assert from 'node:assert/strict';

import { jsonSchema } from '@ai-sdk/provider-utils';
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

test('catalog timing starts after approval and excludes the human wait', async (t) => {
  let now = 1_000;
  t.mock.method(Date, 'now', () => now);
  const phases: Array<[string, number]> = [];
  const runner = createToolRunner({
    onExecution: (phase, call) => phases.push([`${phase}:${call.toolName}`, Date.now()]),
    chain: new MiddlewareChain([{
      name: 'fake-approval',
      async onActing(_context, next) {
        now += 75_000;
        return next();
      },
    }]),
    toolsBundle: bundleWith(async () => { now += 25; return 'ok'; }),
    signal: new AbortController().signal,
    chatSessionId: 'chat-1', turnId: 'turn-1', permissionMode: 'confirm',
  });
  const outcome = await runner.runToolCall({ toolCallId: 'call-1', toolName: 'terminal_execute', args: {} }, [], 1);
  assert.equal(outcome.executionMs, 25);
  assert.deepEqual(phases, [['start:terminal_execute', 76_000], ['end:terminal_execute', 76_025]]);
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

test('cancellation during async validation prevents dispatch even without permission middleware', async () => {
  const controller = new AbortController();
  let executed = 0;
  const execute = async () => { executed += 1; return 'done'; };
  const inputSchema = jsonSchema({ type: 'object' }, {
    validate: async value => {
      controller.abort();
      return { success: true as const, value };
    },
  });
  const runner = createToolRunner({
    chain: new MiddlewareChain(),
    toolsBundle: { ...bundleWith(execute), buildTools: () => ({ terminal_execute: { execute, inputSchema } }) },
    signal: controller.signal,
    chatSessionId: 'chat-1', turnId: 'turn-1', permissionMode: 'confirm',
  });
  const outcome = await runner.runToolCall({ toolCallId: 'call-1', toolName: 'terminal_execute', args: {} }, [], 1);
  assert.equal(executed, 0);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.equal(outcome.executionMs, undefined);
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

test('only transient unplanned catalog reads retry once, through a new permission check', async () => {
  for (const mode of ['success', 'twice', 'write', 'planned', 'denied', 'stopped', 'changed']) {
    const controller = new AbortController();
    const seen: ActingContext[] = [];
    let calls = 0;
    const bundle = bundleWith(async () => {
      calls++;
      if (mode === 'stopped') controller.abort();
      if (mode === 'success' && calls === 2) return { ok: true };
      throw new Error(mode === 'denied' ? 'permission denied' : 'ETIMEDOUT');
    });
    const spec = bundle.specByToolName.get('terminal_execute')!;
    spec.capabilityId = 'sftp.stat';
    spec.policy.write = mode === 'write';
    const runner = createToolRunner({ chain: new MiddlewareChain([captureMiddleware(seen)]), toolsBundle: bundle,
      signal: controller.signal, chatSessionId: 's', turnId: 't', permissionMode: 'confirm',
      resolveTarget: () => ({ sessionId: 's', hostId: mode === 'changed' && calls ? 'changed' : 'h' }) });
    const result = await runner.runToolCall({ toolName: 'terminal_execute', toolCallId: 'one', args: { sessionId: 's' },
      ...(mode === 'planned' ? { plan: { planId: 'p', stepId: 's', invocationHash: 'hash' } } : {}) }, [], 1);
    assert.equal(calls, ['success', 'twice'].includes(mode) ? 2 : 1, mode);
    assert.equal(new Set(seen.map(ctx => ctx.call.toolCallId)).size, calls);
    assert.equal(result.isError, mode !== 'success');
    if (mode === 'write') assert.match(result.preview, /actual outcome/);
  }
});
