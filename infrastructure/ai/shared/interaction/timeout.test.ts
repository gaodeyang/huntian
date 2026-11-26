import test from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';

import {
  clearAllInteractions,
  hasPendingInteraction,
  onInteractionsCleared,
  requestInteraction,
  resolveInteraction,
  reviewInteraction,
  type InteractionRequest,
} from './gate';
import { resolveInteractionDeadlines } from './timeout';

// --- helpers ---------------------------------------------------------------

function stubNow(startMs: number): { advance: (deltaMs: number) => void; restore: () => void } {
  const realNow = Date.now;
  let now = startMs;
  Date.now = () => now;
  return {
    advance: (deltaMs: number) => {
      now += deltaMs;
    },
    restore: () => {
      Date.now = realNow;
    },
  };
}

let idCounter = 0;
function request(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  idCounter += 1;
  return {
    interactionId: `timeout-${Date.now()}-${idCounter}`,
    kind: 'select',
    source: 'huntian',
    chatSessionId: 'chat-1',
    title: 'pick one',
    persistence: 'turn',
    timeoutMs: 60_000,
    ...overrides,
  };
}

// --- deadline resolution -----------------------------------------------------

test('resolveInteractionDeadlines keeps hard deadline >= idle and 3x by default', () => {
  assert.deepEqual(resolveInteractionDeadlines(100), { idleMs: 100, hardDeadlineMs: 300 });
  assert.deepEqual(resolveInteractionDeadlines(5 * 60 * 1000), {
    idleMs: 5 * 60 * 1000,
    hardDeadlineMs: 15 * 60 * 1000,
  });
  // Cap at 30m when 3x would exceed, unless idle itself is larger.
  assert.deepEqual(resolveInteractionDeadlines(20 * 60 * 1000), {
    idleMs: 20 * 60 * 1000,
    hardDeadlineMs: 30 * 60 * 1000,
  });
  assert.deepEqual(resolveInteractionDeadlines(40 * 60 * 1000), {
    idleMs: 40 * 60 * 1000,
    hardDeadlineMs: 40 * 60 * 1000,
  });
  assert.deepEqual(resolveInteractionDeadlines(undefined), {
    idleMs: 5 * 60 * 1000,
    hardDeadlineMs: 15 * 60 * 1000,
  });
});

// --- idle window ---------------------------------------------------------------

test('the idle window auto-resolves with status timeout when nobody answers', async () => {
  clearAllInteractions();
  const cleared: string[] = [];
  const unsub = onInteractionsCleared((ids) => cleared.push(...ids));

  const req = request({ timeoutMs: 30 });
  const answer = await requestInteraction(req);

  assert.equal(answer.status, 'timeout');
  assert.equal(answer.value, undefined);
  assert.ok(typeof answer.latencyMs === 'number');
  assert.ok(cleared.includes(req.interactionId));
  assert.equal(hasPendingInteraction(req.interactionId), false);
  unsub();
  clearAllInteractions();
});

test('a timed-out interaction delivers its autoResolution value', async () => {
  clearAllInteractions();
  const req = request({
    timeoutMs: 20,
    autoResolution: { value: 'fallback-service', status: 'timeout' },
  });
  const answer = await requestInteraction(req);
  assert.equal(answer.status, 'timeout');
  assert.equal(answer.value, 'fallback-service');
  clearAllInteractions();
});

test('a zero-length idle window times out synchronously at registration', async () => {
  clearAllInteractions();
  const req = request({ timeoutMs: 0 });
  const promise = requestInteraction(req);
  assert.equal(hasPendingInteraction(req.interactionId), false);
  const answer = await promise;
  assert.equal(answer.status, 'timeout');
  clearAllInteractions();
});

// --- review re-arm ---------------------------------------------------------------

test('reviewInteraction re-arms a fresh idle window, not the original remainder', async () => {
  clearAllInteractions();
  const cleared: string[] = [];
  const unsub = onInteractionsCleared((ids) => cleared.push(...ids));
  const clock = stubNow(1_000_000);

  try {
    const req = request({ timeoutMs: 100 }); // hard = 300
    const promise = requestInteraction(req);

    // Review near the end of the first idle window.
    clock.advance(70);
    reviewInteraction(req.interactionId);

    // A fresh idle (100ms) keeps it pending well past the original mark at t=100.
    await delay(50);
    assert.equal(cleared.includes(req.interactionId), false, 'must stay pending through re-armed idle');

    // now = start+290; remaining hard = 10ms; re-arm caps to 10.
    clock.advance(220);
    reviewInteraction(req.interactionId);

    const outcome = await Promise.race([
      promise.then((answer) => ({ status: answer.status })),
      delay(120).then(() => ({ status: 'timeout-wait' as const })),
    ]);
    assert.deepEqual(outcome, { status: 'timeout' });
    assert.ok(cleared.includes(req.interactionId));
  } finally {
    clock.restore();
    unsub();
    clearAllInteractions();
  }
});

test('reviewInteraction survives past the idle deadline while reviewing', async () => {
  clearAllInteractions();
  const cleared: string[] = [];
  const unsub = onInteractionsCleared((ids) => cleared.push(...ids));
  const clock = stubNow(3_000_000);

  try {
    const req = request({ timeoutMs: 80 });
    const promise = requestInteraction(req);

    clock.advance(60);
    reviewInteraction(req.interactionId);

    // Wall-clock past the original idle mark; the re-armed idle still has ~80ms.
    await delay(40);
    assert.equal(cleared.includes(req.interactionId), false, 'active review must outlive original idle');

    resolveInteraction({ interactionId: req.interactionId, status: 'answered', value: 'svc', answeredAt: 0 });
    const answer = await promise;
    assert.equal(answer.status, 'answered');
    assert.equal(answer.value, 'svc');
  } finally {
    clock.restore();
    unsub();
    clearAllInteractions();
  }
});

test('repeated review interactions keep re-arming before the hard deadline', async () => {
  clearAllInteractions();
  const cleared: string[] = [];
  const unsub = onInteractionsCleared((ids) => cleared.push(...ids));
  const clock = stubNow(5_000_000);

  try {
    const req = request({ timeoutMs: 100 }); // hard = 300
    const promise = requestInteraction(req);

    clock.advance(60);
    reviewInteraction(req.interactionId);
    clock.advance(60);
    reviewInteraction(req.interactionId);
    clock.advance(60);
    reviewInteraction(req.interactionId);

    // Original idle marks have long passed; still before the hard deadline.
    await delay(20);
    assert.equal(cleared.includes(req.interactionId), false, 'each re-arm must keep it pending');

    resolveInteraction({ interactionId: req.interactionId, status: 'answered', value: 'svc', answeredAt: 0 });
    assert.equal((await promise).status, 'answered');
  } finally {
    clock.restore();
    unsub();
    clearAllInteractions();
  }
});

// --- hard deadline ------------------------------------------------------------------

test('the hard deadline is never exceeded: review past it times out synchronously', async () => {
  clearAllInteractions();
  const cleared: string[] = [];
  const unsub = onInteractionsCleared((ids) => cleared.push(...ids));
  const clock = stubNow(4_000_000);

  try {
    const req = request({ timeoutMs: 50 }); // hard = 150
    const promise = requestInteraction(req);

    clock.advance(160); // past the hard deadline
    reviewInteraction(req.interactionId);

    // Must already be cleared — no setTimeout(0) race window for a late answer.
    assert.ok(cleared.includes(req.interactionId), 'must clear synchronously when hard deadline elapsed');
    const answer = await promise;
    assert.equal(answer.status, 'timeout');

    // A late answer after the hard-deadline timeout must not resurrect it.
    resolveInteraction({ interactionId: req.interactionId, status: 'answered', value: 'svc', answeredAt: 0 });
    assert.equal((await promise).status, 'timeout');
  } finally {
    clock.restore();
    unsub();
    clearAllInteractions();
  }
});
