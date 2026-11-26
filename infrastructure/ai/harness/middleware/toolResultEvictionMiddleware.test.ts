import test from 'node:test';
import assert from 'node:assert/strict';

import { createToolResultEvictionMiddleware } from './toolResultEvictionMiddleware';
import type { ActingContext, ActingOutcome, MiddlewareBase } from './types';

// --- helpers ---------------------------------------------------------------

function actingContext(toolName = 'demo.tool'): ActingContext {
  return {
    call: { toolCallId: 'call-1', toolName, args: {}, capabilityId: toolName },
    stepNumber: 1,
    stepMessages: [],
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
    permissionMode: 'confirm',
  };
}

function textOutcome(value: string, isError = false): ActingOutcome {
  return {
    output: isError ? { type: 'error-text', value } : { type: 'text', value },
    isError,
    preview: value.slice(0, 80),
  };
}

function valueOf(outcome: ActingOutcome): string | undefined {
  return (outcome.output as { value?: string }).value;
}

async function runOnce(
  middleware: MiddlewareBase,
  ctx: ActingContext,
  outcome: ActingOutcome,
): Promise<ActingOutcome> {
  if (!middleware.onActing) assert.fail('eviction middleware must implement onActing');
  return middleware.onActing.call(middleware, ctx, async () => outcome);
}

// --- truncation ------------------------------------------------------------

test('short results pass through untouched', async () => {
  const middleware = createToolResultEvictionMiddleware();
  const outcome = textOutcome('hello world');
  const result = await runOnce(middleware, actingContext(), outcome);
  assert.equal(result, outcome);
});

test('oversized results are truncated head+tail with an eviction marker', async () => {
  const middleware = createToolResultEvictionMiddleware({ maxResultChars: 100 });
  const text = 'H'.repeat(60) + 'M'.repeat(80) + 'T'.repeat(60);
  const result = await runOnce(middleware, actingContext(), textOutcome(text));

  assert.equal(result.output.type, 'text');
  assert.equal(result.isError, false);
  const value = valueOf(result);
  assert.ok(value);
  assert.ok(value.startsWith('H'.repeat(50)));
  assert.ok(value.endsWith('T'.repeat(50)));
  assert.ok(value.includes('[... 100 characters evicted by the context budget middleware ...]'));
  assert.ok(!value.includes('M'));
});

test('truncation preserves error-ness', async () => {
  const middleware = createToolResultEvictionMiddleware({ maxResultChars: 40 });
  const result = await runOnce(
    middleware,
    actingContext(),
    textOutcome('e'.repeat(200), true),
  );
  assert.equal(result.output.type, 'error-text');
  assert.equal(result.isError, true);
  assert.ok(valueOf(result)?.includes('characters evicted'));
});

test('JSON results are truncated into text', async () => {
  const middleware = createToolResultEvictionMiddleware({ maxResultChars: 100 });
  const outcome: ActingOutcome = {
    output: { type: 'json', value: { blob: 'x'.repeat(400) } },
    isError: false,
    preview: 'json',
  };
  const result = await runOnce(middleware, actingContext(), outcome);
  assert.equal(result.output.type, 'text');
  const value = valueOf(result);
  assert.ok(value?.includes('"blob"'));
  assert.ok(value?.includes('characters evicted'));
});

// --- dedupe ----------------------------------------------------------------

test('identical large results are deduped within the turn', async () => {
  const middleware = createToolResultEvictionMiddleware({ minDedupeChars: 8 });
  const ctx = actingContext('terminal_execute');
  const text = 'x'.repeat(20);

  const first = await runOnce(middleware, ctx, textOutcome(text));
  assert.equal(valueOf(first), text);

  const second = await runOnce(middleware, ctx, textOutcome(text));
  const note = '[evicted] Identical 20-character result already returned by terminal_execute earlier in this turn.';
  assert.equal(valueOf(second), note);
  assert.equal(second.preview, note);
  assert.equal(second.isError, false);
  assert.equal(second.output.type, 'text');
});

test('dedupe notes preserve error-ness', async () => {
  const middleware = createToolResultEvictionMiddleware({ minDedupeChars: 8 });
  const ctx = actingContext('terminal_execute');
  const text = 'e'.repeat(20);

  await runOnce(middleware, ctx, textOutcome(text, true));
  const second = await runOnce(middleware, ctx, textOutcome(text, true));
  assert.equal(second.output.type, 'error-text');
  assert.equal(second.isError, true);
  assert.ok(valueOf(second)?.startsWith('[evicted] Identical'));
});

test('the same output from a different tool is not deduped', async () => {
  const middleware = createToolResultEvictionMiddleware({ minDedupeChars: 8 });
  const text = 'x'.repeat(20);
  await runOnce(middleware, actingContext('tool_a'), textOutcome(text));
  const other = await runOnce(middleware, actingContext('tool_b'), textOutcome(text));
  assert.equal(valueOf(other), text);
});

test('repeats below minDedupeChars are legitimate and untouched', async () => {
  const middleware = createToolResultEvictionMiddleware();
  const ctx = actingContext();
  const first = await runOnce(middleware, ctx, textOutcome('ok'));
  const second = await runOnce(middleware, ctx, textOutcome('ok'));
  assert.equal(valueOf(first), 'ok');
  assert.equal(valueOf(second), 'ok');
});

test('the tracked hash set is bounded', async () => {
  const middleware = createToolResultEvictionMiddleware({
    minDedupeChars: 1,
    maxTrackedHashes: 1,
  });
  const first = await runOnce(middleware, actingContext('tool_a'), textOutcome('aaaa'));
  const second = await runOnce(middleware, actingContext('tool_b'), textOutcome('bbbb'));
  // tool_a's hash was evicted to make room, so its repeat is not deduped.
  const third = await runOnce(middleware, actingContext('tool_a'), textOutcome('aaaa'));
  assert.equal(valueOf(first), 'aaaa');
  assert.equal(valueOf(second), 'bbbb');
  assert.equal(valueOf(third), 'aaaa');
});

// --- passthrough -----------------------------------------------------------

test('execution-denied outputs pass through untouched', async () => {
  const middleware = createToolResultEvictionMiddleware({ minDedupeChars: 1 });
  const outcome: ActingOutcome = {
    output: { type: 'execution-denied', reason: 'blocked' },
    isError: true,
    preview: 'blocked',
  };
  const ctx = actingContext();
  const first = await runOnce(middleware, ctx, outcome);
  const second = await runOnce(middleware, ctx, outcome);
  assert.equal(first, outcome);
  assert.equal(second, outcome);
});
