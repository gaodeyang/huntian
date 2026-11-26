import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage } from 'ai';

import { MiddlewareChain } from './chain';
import type {
  ActingContext,
  ActingOutcome,
  MiddlewareBase,
  ReasoningContext,
} from './types';

// --- helpers ---------------------------------------------------------------

function msg(text: string): ModelMessage {
  return { role: 'user', content: text } as ModelMessage;
}

function contentOf(messages: ModelMessage[]): string[] {
  return messages.map(message => String((message as { content?: unknown }).content ?? ''));
}

function reasoningContext(messages: ModelMessage[] = []): ReasoningContext {
  return {
    stepNumber: 1,
    messages,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
  };
}

function actingContext(): ActingContext {
  return {
    call: { toolCallId: 'call-1', toolName: 'demo.tool', args: {}, capabilityId: 'demo.tool' },
    stepNumber: 1,
    stepMessages: [],
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
    permissionMode: 'confirm',
  };
}

const coreOutcome: ActingOutcome = {
  output: { type: 'text', value: 'core-result' },
  isError: false,
  preview: 'core-result',
};

// --- onSystemPrompt --------------------------------------------------------

test('onSystemPrompt is a pipeline in registration order', async () => {
  const chain = new MiddlewareChain([
    { name: 'mw1', onSystemPrompt: prompt => `${prompt}-1` },
    { name: 'mw2' },
    { name: 'mw3', onSystemPrompt: async prompt => `${prompt}-3` },
  ]);
  assert.equal(await chain.runOnSystemPrompt('base'), 'base-1-3');
});

// --- onReasoning -----------------------------------------------------------

test('onReasoning runs outside to inside (reverse registration order)', async () => {
  const order: string[] = [];
  const middlewares: MiddlewareBase[] = ['mw1', 'mw2', 'mw3'].map((name): MiddlewareBase => ({
    name,
    onReasoning: () => { order.push(name); },
  }));
  const chain = new MiddlewareChain(middlewares);
  const result = await chain.runOnReasoning(reasoningContext());
  assert.deepEqual(order, ['mw3', 'mw2', 'mw1']);
  assert.ok(!('veto' in result));
});

test('onReasoning threads replaced messages from outer to inner', async () => {
  const seen: string[][] = [];
  const recorder = (name: string, injected: string): MiddlewareBase => ({
    name,
    onReasoning: ctx => {
      seen.push(contentOf(ctx.messages));
      return { messages: [...ctx.messages, msg(injected)] };
    },
  });
  // mwB registered last => outermost => runs first.
  const chain = new MiddlewareChain([recorder('mwA', 'A'), recorder('mwB', 'B')]);
  const result = await chain.runOnReasoning(reasoningContext([msg('start')]));

  assert.deepEqual(seen, [['start'], ['start', 'B']]);
  if ('veto' in result) assert.fail('expected messages, got a veto');
  assert.deepEqual(contentOf(result.messages), ['start', 'B', 'A']);
});

test('the first veto wins and inner middleware never run', async () => {
  const ran: string[] = [];
  const inner: MiddlewareBase = {
    name: 'inner',
    onReasoning: () => { ran.push('inner'); },
  };
  const vetoer: MiddlewareBase = {
    name: 'vetoer',
    onReasoning: () => {
      ran.push('vetoer');
      return { veto: { text: 'stopped by policy' } };
    },
  };
  const outer: MiddlewareBase = {
    name: 'outer',
    onReasoning: () => { ran.push('outer'); },
  };
  // Execution order: outer -> vetoer -> (inner never).
  const chain = new MiddlewareChain([inner, vetoer, outer]);
  const result = await chain.runOnReasoning(reasoningContext());
  assert.deepEqual(result, { veto: { text: 'stopped by policy' } });
  assert.deepEqual(ran, ['outer', 'vetoer']);
});

// --- onReasoningAfter ------------------------------------------------------

test('onReasoningAfter unwinds in registration order and threads replacements', async () => {
  const a1 = msg('a1');
  const a2 = msg('a2');
  const seen: string[] = [];
  const chain = new MiddlewareChain([
    {
      name: 'mw1',
      onReasoningAfter: ctx => {
        seen.push(contentOf([ctx.assistantMessage ?? msg('?')])[0]!);
        return { assistantMessage: a1 };
      },
    },
    {
      name: 'mw2',
      onReasoningAfter: ctx => {
        seen.push(contentOf([ctx.assistantMessage ?? msg('?')])[0]!);
        return { assistantMessage: a2 };
      },
    },
    {
      name: 'mw3',
      onReasoningAfter: ctx => {
        seen.push(contentOf([ctx.assistantMessage ?? msg('?')])[0]!);
      },
    },
  ]);

  const original = msg('original');
  const result = await chain.runOnReasoningAfter({
    stepNumber: 1,
    messages: [original],
    assistantMessage: original,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
  });

  assert.deepEqual(seen, ['original', 'a1', 'a2']);
  assert.equal(result?.assistantMessage, a2);
});

test('onReasoningAfter returns undefined when nothing is replaced', async () => {
  const chain = new MiddlewareChain([
    { name: 'noop', onReasoningAfter: () => {} },
  ]);
  const result = await chain.runOnReasoningAfter({
    stepNumber: 1,
    messages: [],
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
  });
  assert.equal(result, undefined);
});

// --- onActing --------------------------------------------------------------

test('onActing is an onion with the last-registered middleware outermost', async () => {
  const order: string[] = [];
  const tracer = (name: string): MiddlewareBase => ({
    name,
    async onActing(_ctx, next) {
      order.push(`${name}:before`);
      const outcome = await next();
      order.push(`${name}:after`);
      return outcome;
    },
  });
  const chain = new MiddlewareChain([tracer('mw1'), tracer('mw2')]);
  const result = await chain.runOnActing(actingContext(), async () => {
    order.push('core');
    return coreOutcome;
  });
  assert.equal(result, coreOutcome);
  assert.deepEqual(order, ['mw2:before', 'mw1:before', 'core', 'mw1:after', 'mw2:after']);
});

test('a middleware that skips next() short-circuits with a synthetic result', async () => {
  let coreCalled = false;
  let innerCalled = false;
  const denied: ActingOutcome = {
    output: { type: 'execution-denied', reason: 'blocked by middleware' },
    isError: true,
    preview: 'blocked by middleware',
  };
  const chain = new MiddlewareChain([
    {
      name: 'inner',
      async onActing(_ctx, next) {
        innerCalled = true;
        return next();
      },
    },
    {
      name: 'outer',
      async onActing() {
        return denied;
      },
    },
  ]);
  const result = await chain.runOnActing(actingContext(), async () => {
    coreCalled = true;
    return coreOutcome;
  });
  assert.equal(result, denied);
  assert.equal(coreCalled, false);
  assert.equal(innerCalled, false);
});

test('an outer middleware may transform the core outcome', async () => {
  const chain = new MiddlewareChain([
    {
      name: 'transform',
      async onActing(_ctx, next) {
        const outcome = await next();
        return { ...outcome, preview: 'edited' };
      },
    },
  ]);
  const result = await chain.runOnActing(actingContext(), async () => coreOutcome);
  assert.equal(result.preview, 'edited');
  assert.equal(result.output, coreOutcome.output);
});

// --- registration ----------------------------------------------------------

test('duplicate middleware names are rejected', () => {
  const chain = new MiddlewareChain([{ name: 'a' }]);
  assert.throws(() => chain.use({ name: 'a' }), /already registered/);
  chain.use({ name: 'b' });
  assert.equal(chain.size, 2);
  assert.deepEqual(chain.names(), ['a', 'b']);
});
