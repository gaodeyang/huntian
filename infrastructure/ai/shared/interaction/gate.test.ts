import test from 'node:test';
import assert from 'node:assert/strict';

import { globalTraceStore } from '../../harness/traceStore';
import {
  STORAGE_KEY_AI_INTERACTION_OUTCOMES,
  STORAGE_KEY_AI_INTERACTION_REQUESTS,
} from '../../../config/storageKeys';
import {
  clearAllInteractions,
  clearInteractionIds,
  getPendingInteractionRequests,
  getPendingInteractionStartedAt,
  hasPendingInteraction,
  onInteractionRequested,
  onInteractionResolved,
  onInteractionsCleared,
  pendingInteractionCount,
  registerExternalInteraction,
  replayPendingInteractions,
  requestInteraction,
  resolveInteraction,
  type InteractionAnswer,
  type InteractionRequest,
  type InteractionStatus,
} from './gate';

// --- fake window + localStorage so the multi-window mirror is live -----------

const storageBacking = new Map<string, string>();
const storageHandlers: Array<(event: { key: string | null }) => void> = [];

Object.defineProperty(globalThis, 'localStorage', {
  configurable: true,
  value: {
    getItem: (key: string) => storageBacking.get(key) ?? null,
    setItem: (key: string, value: string) => { storageBacking.set(key, String(value)); },
    removeItem: (key: string) => { storageBacking.delete(key); },
  },
});
Object.defineProperty(globalThis, 'window', {
  configurable: true,
  value: {
    addEventListener: (type: string, handler: (event: { key: string | null }) => void) => {
      if (type === 'storage') storageHandlers.push(handler);
    },
  },
});

/** Simulate another window writing to localStorage and firing the storage event. */
function fireStorageFromOtherWindow(key: string): void {
  for (const handler of storageHandlers) handler({ key });
}

function readMirror<T>(key: string): T[] {
  const raw = storageBacking.get(key);
  return raw ? JSON.parse(raw) as T[] : [];
}

function writeMirrorRaw(key: string, entries: unknown[]): void {
  storageBacking.set(key, JSON.stringify(entries));
}

// --- helpers -------------------------------------------------------------------

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now()}-${idCounter}`;
}

function selectRequest(overrides: Partial<InteractionRequest> = {}): InteractionRequest {
  return {
    interactionId: nextId('int'),
    kind: 'select',
    source: 'huntian',
    chatSessionId: 'chat-1',
    title: 'pick one',
    persistence: 'turn',
    timeoutMs: 60_000,
    options: [
      { value: 'svc:web', label: 'web' },
      { value: 'svc:api', label: 'api' },
    ],
    ...overrides,
  };
}

function answered(interactionId: string, value?: unknown): InteractionAnswer {
  return { interactionId, status: 'answered', value, answeredAt: 0 };
}

// --- request -> resolve ----------------------------------------------------------

test('requestInteraction resolves with the sanitized answer and fills latency', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const promise = requestInteraction(request);
  assert.equal(hasPendingInteraction(request.interactionId), true);

  resolveInteraction(answered(request.interactionId, 'svc:web'));
  const answer = await promise;
  assert.equal(answer.status, 'answered');
  assert.equal(answer.value, 'svc:web');
  assert.equal(typeof answer.latencyMs, 'number');
  assert.ok((answer.latencyMs as number) >= 0);
  assert.equal(hasPendingInteraction(request.interactionId), false);
  clearAllInteractions();
});

test('waiting start survives a duplicate join and replay, and clears on cancellation and timeout', async () => {
  const request = selectRequest();
  const first = requestInteraction(request);
  const start = getPendingInteractionStartedAt(request.interactionId);
  assert.equal(typeof start, 'number');
  const duplicate = requestInteraction(request);
  const replayed: string[] = [];
  replayPendingInteractions(item => replayed.push(item.interactionId));
  assert.ok(replayed.includes(request.interactionId));
  assert.equal(getPendingInteractionStartedAt(request.interactionId), start);
  clearInteractionIds([request.interactionId]);
  assert.equal((await first).status, 'cancelled');
  assert.equal((await duplicate).status, 'cancelled');
  assert.equal(getPendingInteractionStartedAt(request.interactionId), undefined);

  const timed = selectRequest({ timeoutMs: 0 });
  assert.equal((await requestInteraction(timed)).status, 'timeout');
  assert.equal(getPendingInteractionStartedAt(timed.interactionId), undefined);
});

test('a duplicate requestInteraction joins the existing waiters', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const first = requestInteraction(request);
  const second = requestInteraction({ ...request, title: 'ignored duplicate' });
  resolveInteraction(answered(request.interactionId, 'svc:api'));
  const [a, b] = await Promise.all([first, second]);
  assert.equal(a.value, 'svc:api');
  assert.equal(b.value, 'svc:api');
  clearAllInteractions();
});

// --- replay on remount -------------------------------------------------------------

test('replayPendingInteractions re-emits pending requests after a remount', () => {
  clearAllInteractions();
  const request = selectRequest();
  void requestInteraction(request);

  const seen: InteractionRequest[] = [];
  replayPendingInteractions((replayed) => seen.push(replayed));
  assert.equal(seen.length, 1);
  assert.equal(seen[0].interactionId, request.interactionId);
  assert.equal(seen[0].title, 'pick one');
  clearAllInteractions();
});

// --- stale clicks -------------------------------------------------------------------

test('a stale click is a no-op and never fires a second response', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const responses: InteractionAnswer[] = [];
  registerExternalInteraction(request, (answer) => responses.push(answer));

  resolveInteraction(answered(request.interactionId, 'svc:web'));
  resolveInteraction(answered(request.interactionId, 'svc:api'));
  resolveInteraction(answered(request.interactionId, 'svc:web'));

  assert.equal(responses.length, 1);
  assert.equal(responses[0].value, 'svc:web');
  assert.equal(hasPendingInteraction(request.interactionId), false);
  clearAllInteractions();
});

// --- listener ordering ------------------------------------------------------------------

test('request and cleared listeners fire in registration order', async () => {
  clearAllInteractions();
  const order: string[] = [];
  const unsubA = onInteractionRequested(() => order.push('request:A'));
  const unsubB = onInteractionRequested(() => order.push('request:B'));
  const unsubC = onInteractionsCleared(() => order.push('cleared:A'));
  const unsubD = onInteractionsCleared(() => order.push('cleared:B'));

  const request = selectRequest();
  const promise = requestInteraction(request);
  resolveInteraction(answered(request.interactionId, 'x'));
  await promise;

  assert.deepEqual(order, ['request:A', 'request:B', 'cleared:A', 'cleared:B']);
  unsubA(); unsubB(); unsubC(); unsubD();
  clearAllInteractions();
});

// --- scoped clear ---------------------------------------------------------------------

test('clearAllInteractions resolves only the scoped session with cancelled', async () => {
  clearAllInteractions();
  const inScope = selectRequest({ chatSessionId: 'chat-stop' });
  const other = selectRequest({ chatSessionId: 'chat-other' });
  const stopPromise = requestInteraction(inScope);
  const otherPromise = requestInteraction(other);

  const cleared: string[] = [];
  const unsub = onInteractionsCleared((ids) => cleared.push(...ids));
  clearAllInteractions('chat-stop');

  const answer = await stopPromise;
  assert.equal(answer.status, 'cancelled');
  assert.deepEqual(cleared, [inScope.interactionId]);
  assert.equal(hasPendingInteraction(other.interactionId), true);

  clearAllInteractions();
  const cancelled = await otherPromise;
  assert.equal(cancelled.status, 'cancelled');
  unsub();
});

test('clearAllInteractions notifies external backends of cancellation', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const responses: InteractionAnswer[] = [];
  registerExternalInteraction(request, (answer) => responses.push(answer));

  clearAllInteractions('chat-1');
  assert.equal(responses.length, 1);
  assert.equal(responses[0].status, 'cancelled');
  assert.equal(pendingInteractionCount(), 0);
});

test('clearInteractionIds unblocks local waiters without notifying the backend', async () => {
  clearAllInteractions();
  const external = selectRequest();
  const local = selectRequest();
  const externalResponses: InteractionAnswer[] = [];
  registerExternalInteraction(external, (answer) => externalResponses.push(answer));
  const localPromise = requestInteraction(local);

  clearInteractionIds([external.interactionId, local.interactionId, 'unknown-id']);

  const answer = await localPromise;
  assert.equal(answer.status, 'cancelled');
  assert.deepEqual(externalResponses, []);
  assert.equal(pendingInteractionCount(), 0);
});

// --- external registration -----------------------------------------------------------------

test('registerExternalInteraction dedupes ids and the disposer removes the entry', () => {
  clearAllInteractions();
  const request = selectRequest();
  const responses: InteractionAnswer[] = [];
  const disposeFirst = registerExternalInteraction(request, (answer) => responses.push(answer));
  const disposeSecond = registerExternalInteraction(request, () => responses.push(answered('dup')));

  resolveInteraction(answered(request.interactionId, 'svc:web'));
  assert.equal(responses.length, 1);
  assert.equal(responses[0].value, 'svc:web');

  // Disposing after resolution is a no-op; a fresh registration can be disposed.
  disposeFirst();
  disposeSecond();
  assert.equal(hasPendingInteraction(request.interactionId), false);

  const second = selectRequest();
  const dispose = registerExternalInteraction(second, () => {});
  assert.equal(hasPendingInteraction(second.interactionId), true);
  dispose();
  assert.equal(hasPendingInteraction(second.interactionId), false);
  resolveInteraction(answered(second.interactionId, 'x')); // stale — no throw, no response
  clearAllInteractions();
});

// --- multi-window mirror -------------------------------------------------------------------

test('resolution mirrors the outcome and removes the mirrored request', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const promise = requestInteraction(request);

  const mirroredRequests = readMirror<{ request: InteractionRequest }>(STORAGE_KEY_AI_INTERACTION_REQUESTS);
  assert.ok(mirroredRequests.some(entry => entry.request.interactionId === request.interactionId));

  resolveInteraction(answered(request.interactionId, 'svc:web'));
  await promise;

  const remaining = readMirror<{ request: InteractionRequest }>(STORAGE_KEY_AI_INTERACTION_REQUESTS);
  assert.ok(!remaining.some(entry => entry.request.interactionId === request.interactionId));
  const outcomes = readMirror<{ interactionId: string; answer: InteractionAnswer }>(STORAGE_KEY_AI_INTERACTION_OUTCOMES);
  const outcome = outcomes.find(entry => entry.interactionId === request.interactionId);
  assert.ok(outcome);
  assert.equal(outcome.answer.status, 'answered');
  assert.equal(outcome.answer.value, 'svc:web');
  clearAllInteractions();
});

test('an outcome written by another window resolves the local waiter without a second IPC response', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const promise = requestInteraction(request);
  const responses: InteractionAnswer[] = [];
  // A second window would hold the external registration; emulate by checking
  // the local entry never re-dispatches onResolved (it has none) — the key
  // assertion is the waiter resolving from the mirrored answer.
  const winnerAnswer: InteractionAnswer = {
    interactionId: request.interactionId,
    status: 'answered',
    value: 'svc:api',
    answeredAt: Date.now(),
  };
  writeMirrorRaw(STORAGE_KEY_AI_INTERACTION_OUTCOMES, [
    { interactionId: request.interactionId, answer: winnerAnswer, at: Date.now() },
  ]);
  fireStorageFromOtherWindow(STORAGE_KEY_AI_INTERACTION_OUTCOMES);

  const answer = await promise;
  assert.equal(answer.value, 'svc:api');
  assert.equal(answer.status, 'answered');
  assert.equal(hasPendingInteraction(request.interactionId), false);
  assert.deepEqual(responses, []);
  clearAllInteractions();
});

test('an external entry consumed from another window never fires its IPC callback', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const responses: InteractionAnswer[] = [];
  registerExternalInteraction(request, (answer) => responses.push(answer));

  writeMirrorRaw(STORAGE_KEY_AI_INTERACTION_OUTCOMES, [
    {
      interactionId: request.interactionId,
      answer: { interactionId: request.interactionId, status: 'answered', value: 'svc:web', answeredAt: Date.now() },
      at: Date.now(),
    },
  ]);
  fireStorageFromOtherWindow(STORAGE_KEY_AI_INTERACTION_OUTCOMES);

  assert.equal(hasPendingInteraction(request.interactionId), false);
  assert.deepEqual(responses, [], 'the winning window already shipped the IPC response');
  // A late local click is now stale.
  resolveInteraction(answered(request.interactionId, 'svc:api'));
  assert.deepEqual(responses, []);
  clearAllInteractions();
});

test('requests mirrored by another window are imported and answerable locally', () => {
  clearAllInteractions();
  const remoteRequest = selectRequest({ chatSessionId: 'chat-remote' });
  const staleRequest = selectRequest({ chatSessionId: 'chat-remote' });
  const originalStart = Date.now() - 75_000;
  writeMirrorRaw(STORAGE_KEY_AI_INTERACTION_REQUESTS, [
    { request: remoteRequest, at: originalStart },
    // Older than the 2h TTL — must not be imported.
    { request: staleRequest, at: Date.now() - 3 * 60 * 60 * 1000 },
  ]);

  const seen: InteractionRequest[] = [];
  const unsub = onInteractionRequested((request) => seen.push(request));
  fireStorageFromOtherWindow(STORAGE_KEY_AI_INTERACTION_REQUESTS);

  assert.equal(seen.length, 1);
  assert.equal(seen[0].interactionId, remoteRequest.interactionId);
  assert.equal(hasPendingInteraction(remoteRequest.interactionId), true);
  assert.equal(hasPendingInteraction(staleRequest.interactionId), false);
  assert.equal(getPendingInteractionStartedAt(remoteRequest.interactionId), originalStart);
  assert.equal(getPendingInteractionStartedAt(staleRequest.interactionId), undefined);

  // Answering the remote entry writes the outcome for the owning window.
  resolveInteraction(answered(remoteRequest.interactionId, 'svc:web'));
  assert.equal(getPendingInteractionStartedAt(remoteRequest.interactionId), undefined);
  const trace = globalTraceStore.getEvents('chat-remote').find(event =>
    event.type === 'interaction_resolved' && event.interactionId === remoteRequest.interactionId);
  assert.ok(trace?.type === 'interaction_resolved');
  assert.ok((trace.waitMs ?? 0) >= 75_000);
  assert.equal('value' in trace, false);
  const outcomes = readMirror<{ interactionId: string }>(STORAGE_KEY_AI_INTERACTION_OUTCOMES);
  assert.ok(outcomes.some(entry => entry.interactionId === remoteRequest.interactionId));
  unsub();
  clearAllInteractions();
});

test('a request already resolved elsewhere resolves immediately and is not re-raised', async () => {
  clearAllInteractions();
  const request = selectRequest();
  const mirroredAnswer: InteractionAnswer = {
    interactionId: request.interactionId,
    status: 'answered',
    value: 'svc:web',
    answeredAt: Date.now(),
  };
  writeMirrorRaw(STORAGE_KEY_AI_INTERACTION_OUTCOMES, [
    { interactionId: request.interactionId, answer: mirroredAnswer, at: Date.now() },
  ]);

  const seen: InteractionRequest[] = [];
  const unsub = onInteractionRequested((raised) => seen.push(raised));
  const answer = await requestInteraction(request);

  assert.equal(answer.value, 'svc:web');
  assert.equal(hasPendingInteraction(request.interactionId), false);
  assert.deepEqual(seen, []);
  unsub();
  clearAllInteractions();
});

// --- confirm exemption -----------------------------------------------------------------

test('confirm answers pass through verbatim — harness decisions are not model-bound', async () => {
  clearAllInteractions();
  const request = selectRequest({ kind: 'confirm', title: 'approve command' });
  const promise = requestInteraction(request);

  resolveInteraction({
    interactionId: request.interactionId,
    status: 'answered',
    value: { approved: true, scope: 'once', command: 'rm password=hunter2' },
    answeredAt: 0,
  });

  const answer = await promise;
  const value = answer.value as Record<string, unknown>;
  assert.equal(value.approved, true);
  assert.equal(value.command, 'rm password=hunter2');
  clearAllInteractions();
});

// --- resolved subscription ----------------------------------------------------------------

test('onInteractionResolved fires for answered, timeout, and cancelled outcomes', async () => {
  clearAllInteractions();
  const seen: Array<{ id: string; status: InteractionStatus }> = [];
  const unsub = onInteractionResolved((request, answer) => {
    seen.push({ id: request.interactionId, status: answer.status });
  });

  const first = selectRequest();
  const firstPromise = requestInteraction(first);
  resolveInteraction(answered(first.interactionId, 'svc:web'));
  await firstPromise;

  const second = selectRequest({ timeoutMs: 0 }); // synchronous timeout
  void requestInteraction(second);

  const third = selectRequest();
  const thirdPromise = requestInteraction(third);
  clearInteractionIds([third.interactionId]);
  await thirdPromise;

  const fourth = selectRequest({ chatSessionId: 'chat-stop-r' });
  registerExternalInteraction(fourth, () => {});
  clearAllInteractions('chat-stop-r');

  assert.deepEqual(seen, [
    { id: first.interactionId, status: 'answered' },
    { id: second.interactionId, status: 'timeout' },
    { id: third.interactionId, status: 'cancelled' },
    { id: fourth.interactionId, status: 'cancelled' },
  ]);
  unsub();
  clearAllInteractions();
});

// --- pending snapshot ---------------------------------------------------------------------

test('getPendingInteractionRequests snapshots local and external entries', () => {
  clearAllInteractions();
  const local = selectRequest();
  const external = selectRequest({ chatSessionId: 'chat-2' });
  void requestInteraction(local);
  registerExternalInteraction(external, () => {});

  const snapshot = getPendingInteractionRequests();
  assert.deepEqual(
    snapshot.map(request => request.interactionId).sort(),
    [local.interactionId, external.interactionId].sort(),
  );

  clearAllInteractions();
  assert.equal(getPendingInteractionRequests().length, 0);
});

// --- force re-registration ------------------------------------------------------------------

test('force re-registration replaces a live entry and swaps the callback', () => {
  clearAllInteractions();
  const request = selectRequest();
  const seen: InteractionRequest[] = [];
  const unsub = onInteractionRequested((raised) => seen.push(raised));
  const firstResponses: InteractionAnswer[] = [];
  const secondResponses: InteractionAnswer[] = [];

  registerExternalInteraction(request, (answer) => firstResponses.push(answer));
  registerExternalInteraction(
    { ...request, title: 'second registration' },
    (answer) => secondResponses.push(answer),
    { force: true },
  );

  assert.equal(seen.length, 2);
  resolveInteraction(answered(request.interactionId, 'svc:web'));
  assert.deepEqual(firstResponses, []);
  assert.equal(secondResponses.length, 1);
  assert.equal(secondResponses[0].value, 'svc:web');
  unsub();
  clearAllInteractions();
});

test('force re-registration bypasses a mirrored outcome that would dedupe it', () => {
  clearAllInteractions();
  const request = selectRequest();
  const firstResponses: InteractionAnswer[] = [];
  const secondResponses: InteractionAnswer[] = [];

  registerExternalInteraction(request, (answer) => firstResponses.push(answer));
  resolveInteraction(answered(request.interactionId, 'svc:web'));
  assert.equal(firstResponses.length, 1);
  assert.equal(hasPendingInteraction(request.interactionId), false);

  // The mirrored outcome dedupes a plain re-registration...
  registerExternalInteraction(request, (answer) => secondResponses.push(answer));
  assert.equal(hasPendingInteraction(request.interactionId), false);

  // ...but force retires the outcome and re-registers (failed IPC round-trip).
  registerExternalInteraction(request, (answer) => secondResponses.push(answer), { force: true });
  assert.equal(hasPendingInteraction(request.interactionId), true);

  resolveInteraction(answered(request.interactionId, 'svc:api'));
  assert.equal(firstResponses.length, 1);
  assert.equal(secondResponses.length, 1);
  assert.equal(secondResponses[0].value, 'svc:api');
  clearAllInteractions();
});
