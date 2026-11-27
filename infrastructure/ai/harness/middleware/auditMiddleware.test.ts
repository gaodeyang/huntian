import test from 'node:test';
import assert from 'node:assert/strict';

import { createAuditMiddleware } from './auditMiddleware';
import type { ActingContext, ActingOutcome } from './types';
import type { AuditInput } from '../policy/auditLog';

interface Recorded {
  chatSessionId: string;
  input: AuditInput;
}

function fakeSink() {
  const records: Recorded[] = [];
  return {
    records,
    record: (chatSessionId: string, input: AuditInput) => { records.push({ chatSessionId, input }); },
  };
}

function okOutcome(preview = 'up 3 days'): ActingOutcome {
  return { output: { type: 'text', value: preview }, isError: false, preview };
}

function context(overrides: Partial<ActingContext> = {}, callOverrides: Partial<ActingContext['call']> = {}): ActingContext {
  return {
    stepNumber: 1,
    stepMessages: [],
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'confirm',
    abortSignal: new AbortController().signal,
    ...overrides,
    call: {
      toolCallId: 'c1',
      toolName: 'terminal_execute',
      args: { command: 'uptime' },
      capabilityId: 'terminal.execute',
      ...callOverrides,
    },
  };
}

// --- record boundaries (huntianAgent.md: one writer per kind) ----------------------

test('records tool-call before the inner chain and tool-result after it', async () => {
  const sink = fakeSink();
  const seen: string[] = [];
  const middleware = createAuditMiddleware({
    audit: sink,
    now: (() => {
      let t = 100;
      return () => {
        const value = t;
        t += 50;
        return value;
      };
    })(),
  });

  const ctx = context();
  const outcome = await middleware.onActing!(ctx, async () => {
    // The call must already be audited by the time the tool runs.
    seen.push(...sink.records.map(record => record.input.kind));
    return okOutcome();
  });

  assert.deepEqual(seen, ['tool-call']);
  assert.equal(outcome.preview, 'up 3 days');

  assert.deepEqual(sink.records.map(record => record.input.kind), ['tool-call', 'tool-result']);
  const [call, result] = sink.records;
  assert.equal(call.chatSessionId, 'chat-1');
  assert.equal(call.input.turnId, 'turn-1');
  assert.equal(call.input.toolCallId, 'c1');
  assert.equal(call.input.toolName, 'terminal_execute');
  assert.equal(call.input.capabilityId, 'terminal.execute');
  assert.deepEqual(call.input.args, { command: 'uptime' });

  assert.equal(result.input.resultPreview, 'up 3 days');
  assert.equal(result.input.isError, false);
  assert.equal(result.input.durationMs, 50);
  // The result record does not re-carry the args.
  assert.equal(result.input.args, undefined);
});

test('plan step identity and target propagate into both records', async () => {
  const sink = fakeSink();
  const middleware = createAuditMiddleware({ audit: sink });
  const ctx = context({}, {
    plan: { planId: 'plan-1', stepId: 's2', invocationHash: 'hash' },
    target: { sessionId: 'sess-1', hostname: 'web-1' },
  });

  await middleware.onActing!(ctx, async () => okOutcome());

  for (const record of sink.records) {
    assert.equal(record.input.planId, 'plan-1');
    assert.equal(record.input.stepId, 's2');
    assert.deepEqual(record.input.target, { sessionId: 'sess-1', hostname: 'web-1' });
  }
});

test('an error outcome is recorded with isError and its preview', async () => {
  const sink = fakeSink();
  const middleware = createAuditMiddleware({ audit: sink });
  const failure: ActingOutcome = {
    output: { type: 'error-text', value: 'nginx: command not found' },
    isError: true,
    preview: 'nginx: command not found',
  };

  const outcome = await middleware.onActing!(context(), async () => failure);

  assert.equal(outcome, failure);
  const result = sink.records[1];
  assert.equal(result.input.kind, 'tool-result');
  assert.equal(result.input.isError, true);
  assert.equal(result.input.resultPreview, 'nginx: command not found');
});

test('a thrown execution still closes the pair and rethrows', async () => {
  const sink = fakeSink();
  const middleware = createAuditMiddleware({ audit: sink });

  await assert.rejects(
    middleware.onActing!(context(), async () => {
      throw new Error('worker died');
    }),
    /worker died/,
  );

  assert.deepEqual(sink.records.map(record => record.input.kind), ['tool-call', 'tool-result']);
  assert.equal(sink.records[1].input.isError, true);
  assert.equal(sink.records[1].input.resultPreview, 'worker died');
});
