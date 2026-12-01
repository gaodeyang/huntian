import test from 'node:test';
import assert from 'node:assert/strict';
import type { ModelMessage } from 'ai';

import {
  MEMORY_INJECTION_BANNER,
  createMemoryMiddleware,
  hasMemoryInjection,
  renderMemoryInjection,
  type MemoryInjectionQuery,
  type MemoryInjectionSource,
} from './memoryMiddleware';
import type { ReasoningContext } from '../middleware/types';

function reasoningContext(messages: ModelMessage[]): ReasoningContext {
  return {
    stepNumber: 1,
    messages,
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
  };
}

function sourceReturning(injection: HuntianMemoryInjection | undefined): { source: MemoryInjectionSource; queries: MemoryInjectionQuery[] } {
  const queries: MemoryInjectionQuery[] = [];
  return {
    queries,
    source: {
      read: async (query) => {
        queries.push(query);
        return injection;
      },
    },
  };
}

const BOTH: HuntianMemoryInjection = {
  user: { heading: 'user', text: '- mem_u1 [preference] prefers UTC logs' },
  environment: { scopeKey: 'prod@shared', heading: 'prod (shared)', text: '- mem_e1 [fact] deploys run on tuesday' },
  host: { scopeKey: 'ip4_10_0_0_21', match: 'ip', heading: 'web01 (10.0.0.21)', text: '- mem_h1 [fact] runs nginx 1.24' },
};

test('renderMemoryInjection returns null when every index is empty', () => {
  assert.equal(renderMemoryInjection({ user: { heading: 'user', text: '  ' }, environment: null, host: null }), null);
  assert.equal(renderMemoryInjection({ user: { heading: 'user', text: '' }, environment: null, host: { scopeKey: 'k', match: 'ip', heading: 'h', text: '' } }), null);
});

test('renderMemoryInjection carries the staleness banner and every section', () => {
  const text = renderMemoryInjection(BOTH);
  assert.ok(text);
  assert.ok(text.startsWith(MEMORY_INJECTION_BANNER));
  assert.match(text, /## You \(user-level\)\n- mem_u1 \[preference\] prefers UTC logs/u);
  assert.match(text, /## prod \(shared\)\n- mem_e1 \[fact\] deploys run on tuesday/u);
  assert.match(text, /## web01 \(10\.0\.0\.21\)\n- mem_h1 \[fact\] runs nginx 1\.24/u);
  assert.ok(text.indexOf('## You (user-level)') < text.indexOf('## prod (shared)'));
  assert.ok(text.indexOf('## prod (shared)') < text.indexOf('## web01'));
});

test('renderMemoryInjection omits an absent section', () => {
  const userOnly = renderMemoryInjection({ user: BOTH.user, environment: null, host: null });
  assert.ok(userOnly);
  assert.match(userOnly, /## You \(user-level\)/u);
  assert.equal(userOnly.includes('## web01'), false);

  const hostOnly = renderMemoryInjection({ user: { heading: 'user', text: '' }, environment: null, host: BOTH.host });
  assert.ok(hostOnly);
  assert.equal(hostOnly.includes('## You (user-level)'), false);
  assert.match(hostOnly, /## web01 \(10\.0\.0\.21\)/u);

  // The environment layer on its own.
  const environmentOnly = renderMemoryInjection({ user: { heading: 'user', text: '' }, environment: BOTH.environment, host: null });
  assert.ok(environmentOnly);
  assert.match(environmentOnly, /## prod \(shared\)/u);
  assert.equal(environmentOnly.includes('## You (user-level)'), false);
});

test('hasMemoryInjection detects only a system message starting with the banner', () => {
  const asUser: ModelMessage[] = [{ role: 'user', content: MEMORY_INJECTION_BANNER }];
  const otherSystem: ModelMessage[] = [{ role: 'system', content: 'something else' }];
  const injectedSystem: ModelMessage[] = [
    { role: 'system', content: `${MEMORY_INJECTION_BANNER}\n\n## You (user-level)\n- x` },
  ];
  assert.equal(hasMemoryInjection([]), false);
  assert.equal(hasMemoryInjection(asUser), false);
  assert.equal(hasMemoryInjection(otherSystem), false);
  assert.equal(hasMemoryInjection(injectedSystem), true);
});

test('the middleware appends one system message with the rendered indexes', async () => {
  const { source, queries } = sourceReturning(BOTH);
  const middleware = createMemoryMiddleware({ getQuery: () => ({ serverIp: '10.0.0.21' }), source });
  const messages: ModelMessage[] = [{ role: 'user', content: 'check nginx' }];
  const result = await middleware.onReasoning?.(reasoningContext(messages));

  assert.deepEqual(queries, [{ serverIp: '10.0.0.21' }]);
  assert.ok(result);
  assert.ok('messages' in result);
  const next = (result as { messages: ModelMessage[] }).messages;
  assert.equal(next.length, 2);
  assert.equal(next[0], messages[0]);
  assert.equal(next[1].role, 'system');
  assert.ok(typeof next[1].content === 'string');
  assert.ok((next[1].content as string).startsWith(MEMORY_INJECTION_BANNER));
  // The original array is never mutated.
  assert.equal(messages.length, 1);
});

test('the middleware injects once per turn (re-injection after compaction only)', async () => {
  const { source, queries } = sourceReturning(BOTH);
  const middleware = createMemoryMiddleware({ getQuery: () => ({}), source });
  const injected: ModelMessage[] = [
    { role: 'user', content: 'hi' },
    { role: 'system', content: `${MEMORY_INJECTION_BANNER}\n\n## You (user-level)\n- old` },
  ];
  const result = await middleware.onReasoning?.(reasoningContext(injected));
  assert.equal(result, undefined);
  assert.equal(queries.length, 0, 'the store is not even read when the injection is present');
});

test('an empty, failing or unavailable store never blocks the turn', async () => {
  const empty = sourceReturning(undefined);
  const middlewareEmpty = createMemoryMiddleware({ getQuery: () => ({}), source: empty.source });
  assert.equal(await middlewareEmpty.onReasoning?.(reasoningContext([])), undefined);

  const throwing: MemoryInjectionSource = {
    read: async () => {
      throw new Error('store exploded');
    },
  };
  const middlewareThrow = createMemoryMiddleware({ getQuery: () => ({}), source: throwing });
  assert.equal(await middlewareThrow.onReasoning?.(reasoningContext([])), undefined);

  const blank = sourceReturning({ user: { heading: 'user', text: '   ' }, environment: null, host: null });
  const middlewareBlank = createMemoryMiddleware({ getQuery: () => ({}), source: blank.source });
  assert.equal(await middlewareBlank.onReasoning?.(reasoningContext([])), undefined);
});

test('getQuery is read at injection time, not at construction time', async () => {
  const { source, queries } = sourceReturning(BOTH);
  let query: MemoryInjectionQuery = { hostname: 'web01' };
  const middleware = createMemoryMiddleware({ getQuery: () => query, source });
  await middleware.onReasoning?.(reasoningContext([]));
  query = { serverIp: '10.0.0.99', hostId: 'h_99' };
  await middleware.onReasoning?.(reasoningContext([]));
  assert.deepEqual(queries, [{ hostname: 'web01' }, { serverIp: '10.0.0.99', hostId: 'h_99' }]);
});
