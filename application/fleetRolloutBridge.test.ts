import test from 'node:test';
import assert from 'node:assert/strict';

import {
  isFleetRolloutHandoffAvailable,
  registerFleetRolloutHandoff,
  submitFleetRolloutDraft,
} from './fleetRolloutBridge';
import type { FleetRolloutDraft } from './state/fleetRolloutDraft';

const DRAFT: FleetRolloutDraft = {
  goal: 'Upgrade nginx to 1.25',
  group: 'prod/web',
  command: 'apt-get install -y nginx=1.25.*',
  strategy: 'batch',
  batchSize: 2,
  canaryHostIds: ['h1'],
  healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
  onFailure: 'pause',
};

// Runs first: `unavailable` is only observable while no chat has registered.
test('a panel with no Huntian chat mounted is told so, rather than left waiting', async () => {
  assert.equal(isFleetRolloutHandoffAvailable(), false);
  assert.deepEqual(await submitFleetRolloutDraft(DRAFT), { ok: false, reason: 'unavailable' });

  const unregister = registerFleetRolloutHandoff(() => ({
    ok: true, chatSessionId: 'chat-1', planId: 'plan-1',
  }));
  assert.equal(isFleetRolloutHandoffAvailable(), true);

  unregister();
  assert.equal(isFleetRolloutHandoffAvailable(), false);
  assert.deepEqual(await submitFleetRolloutDraft(DRAFT), { ok: false, reason: 'unavailable' });
});

test('the draft crosses the boundary untouched and the chat\'s verdict comes back', async () => {
  const seen: FleetRolloutDraft[] = [];
  const unregister = registerFleetRolloutHandoff(draft => {
    seen.push(draft);
    return { ok: false, reason: 'plan-in-flight' };
  });

  const result = await submitFleetRolloutDraft(DRAFT);
  assert.deepEqual(seen, [DRAFT]);
  assert.deepEqual(result, { ok: false, reason: 'plan-in-flight' });
  unregister();
});

test('a handoff that validates asynchronously is awaited, not raced', async () => {
  const unregister = registerFleetRolloutHandoff(async () => {
    await Promise.resolve();
    return { ok: true, chatSessionId: 'chat-7', planId: 'plan-7' };
  });

  assert.deepEqual(await submitFleetRolloutDraft(DRAFT), {
    ok: true, chatSessionId: 'chat-7', planId: 'plan-7',
  });
  unregister();
});

test('a chat that unmounts late does not steal the slot from the one that replaced it', async () => {
  const first = registerFleetRolloutHandoff(() => ({ ok: false, reason: 'busy' }));
  registerFleetRolloutHandoff(() => ({
    ok: true, chatSessionId: 'chat-2', planId: 'plan-2',
  }));

  // React strict mode mounts, unmounts and remounts; the stale cleanup must not
  // leave the panel talking to nobody.
  first();
  assert.equal(isFleetRolloutHandoffAvailable(), true);
  assert.deepEqual(await submitFleetRolloutDraft(DRAFT), {
    ok: true, chatSessionId: 'chat-2', planId: 'plan-2',
  });
});
