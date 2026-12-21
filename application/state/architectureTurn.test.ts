/**
 * One machine's turn: 浑天 working inside the machine's own window.
 *
 * The turn is the whole of the authority an unattended run has, so what is
 * worth pinning is the shape of the turn: it carries a scope that names one
 * machine, it may not ask a question, and it is not in `observer` mode — in
 * observer mode every write is denied and the grant is never consulted.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { runArchitectureTurn, type ArchitectureTurnInput } from './architectureTurn';
import type { PolicyOpsTurnInput, TurnResult } from '../../infrastructure/ai/harness/turnDrivers/types';
import type { ChatMessage, ProviderConfig } from '../../infrastructure/ai/types';
import { ARCHITECTURE_EXECUTION_CAPABILITIES, ARCHITECTURE_MAX_STEPS } from '../../domain/architectureExecution';

const PROVIDER: ProviderConfig = {
  id: 'provider-1',
  providerId: 'custom',
  name: 'Test provider',
  enabled: true,
  defaultModel: 'test-model',
  apiKey: 'test-key',
};

const INPUT: ArchitectureTurnInput = {
  chatSessionId: 'fleet-architecture-plan-1-h1',
  planId: 'plan-1',
  stepId: 'arch-h1',
  hostId: 'h1',
  hostLabel: 'web-01',
  hostname: '10.0.0.1',
  unitName: 'Web',
  role: 'Frontend',
  requirements: [{ kind: 'software', name: 'nginx', version: '1.25' }],
  sessionId: 'session-h1',
  signal: new AbortController().signal,
};

/** A turn that answers with one paragraph, the way the loop does. */
function answeringTurn(answer: string) {
  return async (turn: PolicyOpsTurnInput): Promise<TurnResult> => {
    const message: ChatMessage = {
      id: turn.assistantMsgId,
      role: 'assistant',
      content: answer,
      timestamp: Date.now(),
    };
    turn.ui.addMessageToSession(turn.chatSessionId, message);
    return { turnId: 'turn-1', reason: 'completed' };
  };
}

const deps = (runTurn: (turn: PolicyOpsTurnInput) => Promise<TurnResult>) => ({
  resolveProvider: () => ({ provider: PROVIDER, modelId: 'test-model' }),
  runTurn,
  readSettings: () => ({ maxIterations: 7 }),
});

test('the turn carries the scope of the one machine it may touch', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, deps(async turn => {
    seen = turn;
    return { turnId: 'turn-1', reason: 'completed' };
  }));

  const grant = seen?.context.scopeGrant;
  assert.equal(grant?.planId, 'plan-1');
  assert.equal(grant?.stepId, 'arch-h1');
  assert.equal(grant?.hostId, 'h1');
  assert.deepEqual([...(grant?.capabilityIds ?? [])], [...ARCHITECTURE_EXECUTION_CAPABILITIES]);
});

test('the turn is unattended and may not ask a question', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, deps(async turn => {
    seen = turn;
    return { turnId: 'turn-1', reason: 'completed' };
  }));

  assert.equal(seen?.context.unattended, true);
});

test('the turn runs in confirm mode, so the scope grant is consulted', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, deps(async turn => {
    seen = turn;
    return { turnId: 'turn-1', reason: 'completed' };
  }));

  // In observer mode every write is denied and the grant is never read; in
  // bypass mode nothing is asked and the grant is beside the point.
  assert.equal(seen?.context.permissionMode, 'confirm');
  assert.equal(seen?.context.globalPermissionMode, 'confirm');
});

test('the turn is allowed only the capabilities a machine can be configured with', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, deps(async turn => {
    seen = turn;
    return { turnId: 'turn-1', reason: 'completed' };
  }));

  assert.deepEqual([...(seen?.context.allowedCapabilityIds ?? [])], [...ARCHITECTURE_EXECUTION_CAPABILITIES]);
});

test('the prompt states the expectation of this machine', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, deps(async turn => {
    seen = turn;
    return { turnId: 'turn-1', reason: 'completed' };
  }));

  assert.match(seen?.userText ?? '', /web-01 \(10\.0\.0\.1\)/);
  assert.match(seen?.userText ?? '', /- nginx 1\.25/);
});

test('the answer the agent gave is the window\'s caption', async () => {
  const result = await runArchitectureTurn(INPUT, deps(answeringTurn('nginx 1.25 is installed and running.')));

  assert.equal(result.ok, true);
  assert.equal(result.message, 'nginx 1.25 is installed and running.');
});

test('a turn that was stopped reports it', async () => {
  const result = await runArchitectureTurn(INPUT, deps(async () => ({ turnId: 'turn-1', reason: 'aborted' })));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /stopped/);
});

test('partial output before a model failure is not a successful machine report', async () => {
  const result = await runArchitectureTurn(INPUT, deps(async turn => {
    await answeringTurn('checking logs')(turn);
    return { turnId: 'turn-1', reason: 'error' };
  }));
  assert.equal(result.ok, false);
  assert.equal(result.message, 'checking logs');
});

test('a turn that said nothing about the machine is a failure', async () => {
  const result = await runArchitectureTurn(INPUT, deps(answeringTurn('   ')));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /said nothing/);
});

test('a turn that threw is that machine\'s problem alone', async () => {
  const result = await runArchitectureTurn(INPUT, deps(async () => {
    throw new Error('The provider went away.');
  }));

  assert.equal(result.ok, false);
  assert.equal(result.error, 'The provider went away.');
});

test('a machine with no provider is not configured at all', async () => {
  let called = false;
  const result = await runArchitectureTurn(INPUT, {
    resolveProvider: () => null,
    runTurn: async () => {
      called = true;
      return { turnId: 'turn-1', reason: 'completed' };
    },
  });

  assert.equal(called, false);
  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /No AI provider/);
});

test('the operator\'s own limit on the turn is honoured', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, {
    resolveProvider: () => ({ provider: PROVIDER, modelId: 'test-model' }),
    runTurn: async turn => {
      seen = turn;
      return { turnId: 'turn-1', reason: 'completed' };
    },
    readSettings: () => ({ maxIterations: 3 }),
  });

  assert.equal(seen?.maxIterations, 3);
});

test('a turn with no operator limit gets the fleet\'s own budget', async () => {
  let seen: PolicyOpsTurnInput | undefined;
  await runArchitectureTurn(INPUT, {
    resolveProvider: () => ({ provider: PROVIDER, modelId: 'test-model' }),
    runTurn: async turn => {
      seen = turn;
      return { turnId: 'turn-1', reason: 'completed' };
    },
    readSettings: () => ({}),
  });

  // Configuring a machine is longer than answering a question, so the fleet's
  // budget is its own — but only when the operator has not set one.
  assert.equal(seen?.maxIterations, ARCHITECTURE_MAX_STEPS);
});

test('a turn that ran out of steps did not configure the machine', async () => {
  const result = await runArchitectureTurn(INPUT, deps(async turn => {
    const message: ChatMessage = {
      id: turn.assistantMsgId,
      role: 'assistant',
      content: 'Still checking whether the mirror is reachable.',
      timestamp: Date.now(),
    };
    turn.ui.addMessageToSession(turn.chatSessionId, message);
    return { turnId: 'turn-1', reason: 'completed', stepLimitReached: true };
  }));

  assert.equal(result.ok, false);
  assert.match(result.error ?? '', /ran out of steps/);
});

test('the caption drops the reasoning a provider delivered inline', async () => {
  const result = await runArchitectureTurn(INPUT, deps(answeringTurn(
    '<think>the mirror is unreachable</think>nginx 1.25 is installed and running.',
  )));

  assert.equal(result.ok, true);
  assert.equal(result.message, 'nginx 1.25 is installed and running.');
});
