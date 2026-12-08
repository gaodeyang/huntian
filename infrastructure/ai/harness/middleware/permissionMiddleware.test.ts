/**
 * The permission middleware, and the scope a turn nobody is watching runs in.
 *
 * The scope grant is the whole authority of an unattended turn: the operator's
 * card said "this machine, these capabilities", and the grant is what says so
 * to the engine. What has to be true of it is narrow — a call inside the scope
 * is allowed without a card, a call outside it is refused rather than asked
 * (there is nobody to ask), and a self-check ask is never satisfied by it,
 * because a self-check is bypass-immune.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { createPermissionMiddleware } from './permissionMiddleware';
import { PermissionEngine } from '../policy/permissionEngine';
import type { ActingContext, ActingOutcome } from './types';

const SCOPE = {
  planId: 'plan-1',
  stepId: 'arch-h1',
  hostId: 'h1',
  capabilityIds: ['terminal.execute', 'sftp.write'],
};

const ALLOWED: ActingOutcome = {
  output: { type: 'success', value: 'ok' },
  isError: false,
  preview: 'ok',
};

function context(overrides: Partial<ActingContext['call']> = {}): ActingContext {
  return {
    call: {
      toolCallId: 'call-1',
      toolName: 'terminal_execute',
      args: { command: 'nginx -v' },
      capabilityId: 'terminal.execute',
      policy: { write: true, bypassesApproval: false },
      target: { sessionId: 'session-h1', hostId: 'h1', hostname: '10.0.0.1' },
      ...overrides,
    },
    stepNumber: 1,
    stepMessages: [],
    chatSessionId: 'fleet-architecture-plan-1-h1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
    permissionMode: 'confirm',
  };
}

/** Runs the middleware and reports what it decided. */
async function decide(
  ctx: ActingContext,
  options: { scopeGrant?: typeof SCOPE | null; requestApproval?: () => Promise<boolean> } = {},
): Promise<{ outcome: ActingOutcome; asked: number }> {
  let asked = 0;
  const middleware = createPermissionMiddleware({
    engine: new PermissionEngine(),
    permissionMode: 'confirm',
    ...(options.scopeGrant ? { scopeGrant: options.scopeGrant } : {}),
    requestApproval: async () => {
      asked += 1;
      return options.requestApproval ? options.requestApproval() : true;
    },
  });
  const outcome = await middleware.onActing!(ctx, async () => ALLOWED);
  return { outcome, asked };
}

test('a call inside the scope is allowed without asking', async () => {
  const { outcome, asked } = await decide(context(), { scopeGrant: SCOPE });

  assert.equal(outcome, ALLOWED);
  assert.equal(asked, 0);
});

test('a call on another machine is refused rather than asked', async () => {
  const { outcome, asked } = await decide(
    context({ target: { sessionId: 'session-h2', hostId: 'h2' } }),
    { scopeGrant: SCOPE },
  );

  assert.equal(outcome.isError, true);
  assert.equal(asked, 0);
  assert.match(outcome.preview, /may only work on the machine the plan approved/);
});

test('a call with a capability outside the scope is refused', async () => {
  const { outcome, asked } = await decide(
    context({ capabilityId: 'vault.read' }),
    { scopeGrant: SCOPE },
  );

  assert.equal(outcome.isError, true);
  assert.equal(asked, 0);
});

test('a self-check ask is never satisfied by the scope', async () => {
  // The self-check is bypass-immune: no scope, no stored grant and no card may
  // wave a destructive command through.
  const { outcome, asked } = await decide(
    context({ args: { command: 'rm -rf / --no-preserve-root' } }),
    { scopeGrant: SCOPE },
  );

  assert.equal(outcome.isError, true);
  assert.equal(asked, 0);
});

test('a denial is never turned into an allowance by the scope', async () => {
  // A rule that denies is settled before the scope is read: the scope settles
  // questions, it does not overrule answers.
  const { outcome, asked } = await decide(
    context({
      capabilityId: 'terminal.execute',
      args: { command: 'mkfs.ext4 /dev/sda1' },
    }),
    { scopeGrant: SCOPE },
  );

  assert.equal(outcome.isError, true);
  assert.equal(asked, 0);
  assert.match(outcome.preview, /Filesystem format|mkfs/i);
});

test('without a scope the call is asked, as it is in a chat', async () => {
  const { outcome, asked } = await decide(context());

  assert.equal(outcome, ALLOWED);
  assert.equal(asked, 1);
});

test('a denied card stops the call', async () => {
  const { outcome, asked } = await decide(context(), { requestApproval: async () => false });

  assert.equal(outcome.isError, true);
  assert.equal(asked, 1);
  assert.equal(outcome.preview, 'User denied tool execution.');
});
