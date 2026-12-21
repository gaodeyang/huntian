/**
 * The generic interaction gate — one registry, one lifecycle, one audit trail
 * for everything "the agent needs something from the user"
 * (docs/huntian/interactions.md §3).
 *
 * Two entry paths:
 *  - Local (pull):    `requestInteraction(req)` → `Promise<InteractionAnswer>`.
 *                     Used by the ask_user tool and harness gates; the
 *                     self-written loop awaits inside the tool's execute.
 *  - External (push): `registerExternalInteraction(req, onResolved)` → disposer.
 *                     Used by IPC backends (Codex app-server, Codebuddy, MCP).
 *
 * Invariants:
 *  - The registry is the source of truth, not the UI: a stale click is a
 *    no-op, never a second IPC response (§3.3).
 *  - First answer wins. When the same chat is open in two windows both may
 *    render the card; the outcome mirror in localStorage makes the losing
 *    window drop its card and resolve from the winner's sanitized answer
 *    (§1.5). There is never a second IPC response.
 *  - Local answers are model-bound: secret fields are masked, then the whole
 *    answer passes the modelSecretRedaction scrubber (§3.6). External
 *    callbacks receive the raw answer — backend wire formats are unchanged.
 *  - `clearAllInteractions` resolves every waiter. Stop must abort the model
 *    call AND unblock the tool, or the loop would wait forever (§3.5).
 */

import { localStorageAdapter } from '../../../persistence/localStorageAdapter';
import {
  STORAGE_KEY_AI_INTERACTION_OUTCOMES,
  STORAGE_KEY_AI_INTERACTION_REQUESTS,
} from '../../../config/storageKeys';
import { parseInteractionFormFields } from '../../../../domain/interactionForm';
import { redactSecretsInValueForModel } from '../../harness/modelSecretRedaction';
import { globalTraceStore } from '../../harness/traceStore';
import type { AgentBackend } from '../../harness/types';
import { appendInteractionAudit, buildInteractionAuditRecord } from './audit';
import {
  createInteractionTimeout,
  resolveInteractionDeadlines,
  type InteractionTimeoutHandle,
} from './timeout';
import type { InteractionAnswer, InteractionRequest } from './types';

export type { InteractionAnswer, InteractionRequest, InteractionStatus } from './types';
export type {
  InteractionKind,
  InteractionOption,
  InteractionQuestion,
  InteractionSource,
  StepDecision,
} from './types';

/**
 * Placeholder replacing a secret field's value before the answer becomes
 * model-bound. Stronger than redaction: the plaintext is never echoed.
 */
export const INTERACTION_SECRET_MASK = '(provided, value hidden)';

interface PendingInteraction {
  request: InteractionRequest;
  createdAt: number;
  /** Local waiters (requestInteraction callers). Empty for external entries. */
  waiters: Array<(answer: InteractionAnswer) => void>;
  /** External IPC callback; receives the raw (unmasked) answer. */
  onResolved?: (answer: InteractionAnswer) => void;
  /** Imported from another window's request mirror; that window owns the timer. */
  remote: boolean;
  timeout?: InteractionTimeoutHandle;
}

const pending = new Map<string, PendingInteraction>();

type RequestListener = (request: InteractionRequest) => void;
type ClearedListener = (interactionIds: string[]) => void;
type ResolvedListener = (request: InteractionRequest, answer: InteractionAnswer) => void;
const listeners = new Set<RequestListener>();
const clearedListeners = new Set<ClearedListener>();
const resolvedListeners = new Set<ResolvedListener>();

let traceEventCounter = 0;

function nextTraceEventId(prefix: string): string {
  traceEventCounter += 1;
  return `${prefix}-${Date.now()}-${traceEventCounter}`;
}

function backendForSource(source: InteractionRequest['source']): AgentBackend {
  switch (source) {
    case 'huntian':
    case 'fleet-panel':
      // The panel runs Huntian capabilities, so its cards are policy-ops too.
      return 'policy-ops';
    case 'codex-app-server':
    case 'codebuddy':
    case 'sdk':
      return 'external-sdk';
    default:
      // 'mcp' — matches approvalGate's non-codex backend fallback.
      return 'policy-ops';
  }
}

function emitInteractionTrace(
  type: 'interaction_requested' | 'interaction_resolved',
  request: InteractionRequest,
  resolution?: Pick<InteractionAnswer, 'status' | 'latencyMs'>,
): void {
  const base = {
    sessionId: request.chatSessionId,
    chatSessionId: request.chatSessionId,
    backend: request.backend ?? backendForSource(request.source),
    timestamp: Date.now(),
    ...(request.turnId ? { turnId: request.turnId } : {}),
    ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
  };
  if (type === 'interaction_requested') {
    globalTraceStore.append({
      ...base,
      id: nextTraceEventId('interaction-requested'),
      type,
      interactionId: request.interactionId,
      kind: request.kind,
      source: request.source,
      title: request.title,
      ...(request.options ? { options: request.options } : {}),
    });
    return;
  }
  globalTraceStore.append({
    ...base,
    id: nextTraceEventId('interaction-resolved'),
    type,
    interactionId: request.interactionId,
    kind: request.kind,
    status: resolution?.status ?? 'answered',
    ...(resolution?.latencyMs != null && Number.isFinite(resolution.latencyMs)
      ? { waitMs: Math.max(0, resolution.latencyMs) } : {}),
  });
}

function fireRequested(request: InteractionRequest): void {
  for (const listener of listeners) {
    try { listener(request); } catch { /* ignore listener errors */ }
  }
}

function fireCleared(interactionIds: string[]): void {
  if (interactionIds.length === 0) return;
  for (const listener of clearedListeners) {
    try { listener(interactionIds); } catch { /* ignore listener errors */ }
  }
}

function fireResolved(request: InteractionRequest, answer: InteractionAnswer): void {
  for (const listener of resolvedListeners) {
    try { listener(request, answer); } catch { /* ignore listener errors */ }
  }
}

// --- redaction ---------------------------------------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Mask secret-bearing fields before the answer becomes model-bound (§3.6):
 * Codex-style `isSecret` questions and JSON-Schema `format: 'password'`
 * fields. The plaintext stays in the form state and is never echoed.
 */
function maskSecretAnswerFields(
  request: InteractionRequest,
  answer: InteractionAnswer,
): InteractionAnswer {
  let masked = answer;

  if (answer.answers && request.questions?.length) {
    const secretIds = new Set(
      request.questions.filter(question => question.isSecret).map(question => question.id),
    );
    if (secretIds.size > 0) {
      const answers = { ...answer.answers };
      for (const id of secretIds) {
        const entry = answers[id];
        if (entry?.answers?.length) {
          answers[id] = { answers: entry.answers.map(() => INTERACTION_SECRET_MASK) };
        }
      }
      masked = { ...masked, answers };
    }
  }

  if (request.kind === 'form' && request.schema && isPlainObject(answer.value)) {
    const passwordFields = parseInteractionFormFields(request.schema)
      .filter(field => field.format === 'password')
      .map(field => field.id);
    if (passwordFields.length > 0) {
      const value = { ...answer.value };
      for (const fieldId of passwordFields) {
        if (fieldId in value) value[fieldId] = INTERACTION_SECRET_MASK;
      }
      masked = { ...masked, value };
    }
  }

  return masked;
}

/**
 * The full model-bound sanitisation pipeline: run the same scrubber as tool
 * results, then mask declared secret fields. Masking last means a field the
 * request declared secret deterministically carries the mask placeholder
 * (telling the model "the user provided this") rather than a generic
 * key-name redaction. Never mutates the source answer — the external IPC
 * path ships the original.
 */
export function sanitizeInteractionAnswer(
  request: InteractionRequest,
  answer: InteractionAnswer,
): InteractionAnswer {
  const redacted = redactSecretsInValueForModel(answer, request.chatSessionId);
  return maskSecretAnswerFields(request, redacted);
}

// --- localStorage mirror (multi-window, §1.5) --------------------------------

interface MirroredRequest { request: InteractionRequest; at: number }
interface MirroredOutcome { interactionId: string; answer: InteractionAnswer; at: number }

const MIRROR_MAX_ENTRIES = 100;
const MIRROR_TTL_MS = 2 * 60 * 60 * 1000;

function mirrorAvailable(): boolean {
  // The renderer always has the full trio; test fakes may install a partial
  // window (bridge only), and the mirror must stay inert there.
  return typeof window !== 'undefined'
    && typeof window.addEventListener === 'function'
    && typeof globalThis.localStorage !== 'undefined';
}

function readMirror<T>(key: string): T[] {
  const raw = localStorageAdapter.read<unknown>(key);
  return Array.isArray(raw) ? raw as T[] : [];
}

function freshEntries<T extends { at: number }>(entries: T[]): T[] {
  const cutoff = Date.now() - MIRROR_TTL_MS;
  return entries.filter(entry => entry.at >= cutoff);
}

function writeRequestMirror(request: InteractionRequest): void {
  if (!mirrorAvailable()) return;
  const entries = freshEntries(readMirror<MirroredRequest>(STORAGE_KEY_AI_INTERACTION_REQUESTS))
    .filter(entry => entry.request.interactionId !== request.interactionId);
  entries.push({ request, at: Date.now() });
  localStorageAdapter.write(STORAGE_KEY_AI_INTERACTION_REQUESTS, entries.slice(-MIRROR_MAX_ENTRIES));
}

function removeRequestMirror(interactionId: string): void {
  if (!mirrorAvailable()) return;
  const entries = readMirror<MirroredRequest>(STORAGE_KEY_AI_INTERACTION_REQUESTS)
    .filter(entry => entry.request.interactionId !== interactionId);
  localStorageAdapter.write(STORAGE_KEY_AI_INTERACTION_REQUESTS, entries);
}

function writeOutcomeMirror(answer: InteractionAnswer): void {
  if (!mirrorAvailable()) return;
  const entries = freshEntries(readMirror<MirroredOutcome>(STORAGE_KEY_AI_INTERACTION_OUTCOMES))
    .filter(entry => entry.interactionId !== answer.interactionId);
  entries.push({ interactionId: answer.interactionId, answer, at: Date.now() });
  localStorageAdapter.write(STORAGE_KEY_AI_INTERACTION_OUTCOMES, entries.slice(-MIRROR_MAX_ENTRIES));
}

function findMirroredOutcome(interactionId: string): InteractionAnswer | undefined {
  if (!mirrorAvailable()) return undefined;
  return freshEntries(readMirror<MirroredOutcome>(STORAGE_KEY_AI_INTERACTION_OUTCOMES))
    .find(entry => entry.interactionId === interactionId)?.answer;
}

/** Retire a mirrored outcome so a forced re-registration is not deduped away. */
function removeOutcomeMirror(interactionId: string): void {
  if (!mirrorAvailable()) return;
  const entries = readMirror<MirroredOutcome>(STORAGE_KEY_AI_INTERACTION_OUTCOMES)
    .filter(entry => entry.interactionId !== interactionId);
  localStorageAdapter.write(STORAGE_KEY_AI_INTERACTION_OUTCOMES, entries);
}

/**
 * Import requests mirrored by other windows so this window renders the card
 * too. Remote entries carry no waiter and arm no timer — the originating
 * window owns the loop and the timeout.
 */
function syncRemoteRequests(notify: boolean): void {
  if (!mirrorAvailable()) return;
  for (const entry of freshEntries(readMirror<MirroredRequest>(STORAGE_KEY_AI_INTERACTION_REQUESTS))) {
    const id = entry.request.interactionId;
    if (pending.has(id)) continue;
    if (findMirroredOutcome(id)) continue; // resolved elsewhere before we saw it
    pending.set(id, { request: entry.request, createdAt: entry.at, waiters: [], remote: true });
    if (notify) fireRequested(entry.request);
  }
}

/**
 * Consume outcomes written by another window: drop the local card, resolve
 * local waiters from the winner's sanitized answer. The winner already
 * shipped any external IPC response — never call onResolved here.
 */
function consumeRemoteOutcomes(): void {
  if (!mirrorAvailable()) return;
  const clearedIds: string[] = [];
  for (const entry of freshEntries(readMirror<MirroredOutcome>(STORAGE_KEY_AI_INTERACTION_OUTCOMES))) {
    const local = pending.get(entry.interactionId);
    if (!local) continue;
    pending.delete(entry.interactionId);
    local.timeout?.cancel();
    appendInteractionAudit(buildInteractionAuditRecord(local.request, entry.answer));
    emitInteractionTrace('interaction_resolved', local.request, entry.answer);
    for (const waiter of local.waiters) {
      try { waiter(entry.answer); } catch { /* ignore */ }
    }
    fireResolved(local.request, entry.answer);
    clearedIds.push(entry.interactionId);
  }
  fireCleared(clearedIds);
}

let mirrorSubscribed = false;

function ensureMirrorSubscription(): void {
  if (mirrorSubscribed || !mirrorAvailable()) return;
  mirrorSubscribed = true;
  // The native storage event fires only in the *other* windows — exactly the
  // cross-window channel we need; same-window state is already up to date.
  window.addEventListener('storage', (event: StorageEvent) => {
    if (event.key === STORAGE_KEY_AI_INTERACTION_OUTCOMES) consumeRemoteOutcomes();
    else if (event.key === STORAGE_KEY_AI_INTERACTION_REQUESTS) syncRemoteRequests(true);
  });
}

// --- resolution ----------------------------------------------------------------

function timeoutAnswer(request: InteractionRequest, createdAt: number): InteractionAnswer {
  const answeredAt = Date.now();
  const answer: InteractionAnswer = {
    interactionId: request.interactionId,
    status: 'timeout',
    answeredAt,
    latencyMs: answeredAt - createdAt,
  };
  if (request.autoResolution && 'value' in request.autoResolution) {
    answer.value = request.autoResolution.value;
  }
  return answer;
}

interface DispatchOptions {
  /** External IPC callbacks receive the raw answer (wire format unchanged). */
  raw?: boolean;
  /** False when consuming an outcome another window already audited/mirrored. */
  record?: boolean;
}

function dispatchResolution(
  request: InteractionRequest,
  answer: InteractionAnswer,
  opts: DispatchOptions = {},
): void {
  const entry = pending.get(answer.interactionId);
  if (entry) {
    pending.delete(answer.interactionId);
    entry.timeout?.cancel();
  }

  // Confirm answers are harness-bound decisions ({approved, scope, ...}),
  // never model-bound content — they pass through verbatim so rule text and
  // decision flags cannot be corrupted by the scrubber.
  const sanitized = request.kind === 'confirm'
    ? answer
    : sanitizeInteractionAnswer(request, answer);

  if (opts.record !== false) {
    appendInteractionAudit(buildInteractionAuditRecord(request, sanitized));
    removeRequestMirror(answer.interactionId);
    writeOutcomeMirror(sanitized);
  }
  emitInteractionTrace('interaction_resolved', request, answer);

  for (const waiter of entry?.waiters ?? []) {
    try { waiter(sanitized); } catch { /* ignore */ }
  }
  if (entry?.onResolved) {
    try { entry.onResolved(opts.raw ? answer : sanitized); } catch { /* ignore */ }
  }
  fireResolved(request, sanitized);

  fireCleared([answer.interactionId]);
}

// --- public API ------------------------------------------------------------------

/**
 * Raise an interaction from inside this renderer (ask_user tool, harness
 * gates). The promise resolves with the sanitized, model-bound answer — on
 * user input, timeout (with `autoResolution.value`), or cancellation. A
 * duplicate request for the same id joins the existing waiters.
 */
export function requestInteraction(request: InteractionRequest): Promise<InteractionAnswer> {
  ensureMirrorSubscription();

  // Another window already resolved this id — never re-raise it.
  const mirrored = findMirroredOutcome(request.interactionId);
  if (mirrored) return Promise.resolve(mirrored);

  const existing = pending.get(request.interactionId);
  if (existing) {
    return new Promise<InteractionAnswer>((resolve) => { existing.waiters.push(resolve); });
  }

  const entry: PendingInteraction = {
    request,
    createdAt: Date.now(),
    waiters: [],
    remote: false,
  };
  const promise = new Promise<InteractionAnswer>((resolve) => { entry.waiters.push(resolve); });
  pending.set(request.interactionId, entry);
  writeRequestMirror(request);

  emitInteractionTrace('interaction_requested', request);
  fireRequested(request);

  // Armed after registration and notification so a degenerate zero-length
  // idle window still finds the entry and fires in a sane order.
  entry.timeout = createInteractionTimeout(
    entry.createdAt,
    resolveInteractionDeadlines(request.timeoutMs),
    () => { dispatchResolution(request, timeoutAnswer(request, entry.createdAt), { raw: true }); },
  );

  return promise;
}

/**
 * Register an interaction raised by an external backend over IPC. Push-based:
 * the card renders here and `onResolved` ships the raw answer back. The
 * backend owns its timer unless `timeoutMs` explicitly asks for a local one.
 * Returns a disposer that removes the registration when the backend session
 * ends. Duplicate ids are ignored (the first registration wins), unless
 * `force` is set — then the existing entry and any mirrored outcome are
 * replaced (a backend re-raising the same id after a failed IPC round-trip,
 * or an elicitation protocol that reuses request ids, must win).
 */
export function registerExternalInteraction(
  request: InteractionRequest,
  onResolved: (answer: InteractionAnswer) => void,
  opts?: { force?: boolean },
): () => void {
  ensureMirrorSubscription();
  const id = request.interactionId;

  const existing = pending.get(id);
  if (existing && !opts?.force) return () => {};
  if (!opts?.force && findMirroredOutcome(id)) return () => {};
  if (existing) {
    pending.delete(id);
    existing.timeout?.cancel();
  }
  if (opts?.force) removeOutcomeMirror(id);

  const entry: PendingInteraction = {
    request,
    createdAt: Date.now(),
    waiters: existing?.waiters ?? [],
    onResolved,
    remote: false,
  };
  pending.set(id, entry);

  if (request.timeoutMs != null) {
    entry.timeout = createInteractionTimeout(
      entry.createdAt,
      resolveInteractionDeadlines(request.timeoutMs),
      () => { dispatchResolution(request, timeoutAnswer(request, entry.createdAt), { raw: true }); },
    );
  }

  emitInteractionTrace('interaction_requested', request);
  fireRequested(request);

  return () => {
    if (pending.get(id) !== entry) return;
    pending.delete(id);
    entry.timeout?.cancel();
    removeRequestMirror(id);
    fireCleared([id]);
  };
}

/**
 * Called from the UI when the user answers. A stale click (the entry is
 * already gone) is a no-op — the registry is the source of truth, so there
 * is never a second IPC response (§3.3). First answer wins (§1.5).
 */
export function resolveInteraction(answer: InteractionAnswer): void {
  const entry = pending.get(answer.interactionId);
  if (!entry) return;
  const answeredAt = answer.answeredAt || Date.now();
  dispatchResolution(entry.request, {
    ...answer,
    answeredAt,
    latencyMs: answer.latencyMs ?? (answeredAt - entry.createdAt),
  }, { raw: true });
}

/**
 * Re-arm the idle window after review activity (focus, scroll, key) — never
 * past the hard deadline. Mirrors `cancelApprovalTimeout` (§3.4).
 */
export function reviewInteraction(interactionId: string): void {
  pending.get(interactionId)?.timeout?.review();
}

/** Subscribe to interaction requests (UI cards). Returns an unsubscribe. */
export function onInteractionRequested(listener: RequestListener): () => void {
  ensureMirrorSubscription();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** Subscribe to interaction cleared/removed events (UI removes cards). */
export function onInteractionsCleared(listener: ClearedListener): () => void {
  clearedListeners.add(listener);
  return () => { clearedListeners.delete(listener); };
}

/**
 * Subscribe to resolutions with the sanitized answer — answered, timed out,
 * or cancelled. Adapters use this to translate gate outcomes back into their
 * legacy event shapes (e.g. approval_resolved on timeout) without owning a
 * pending map.
 */
export function onInteractionResolved(listener: ResolvedListener): () => void {
  resolvedListeners.add(listener);
  return () => { resolvedListeners.delete(listener); };
}

/** Use the original wait start even after a window switch or a card remount. */
export function getPendingInteractionStartedAt(interactionId: string): number | undefined {
  return pending.get(interactionId)?.createdAt;
}

/** Snapshot of every still-pending request, for adapter-side lookups. */
export function getPendingInteractionRequests(): InteractionRequest[] {
  return Array.from(pending.values(), entry => entry.request);
}

/**
 * Replay every still-pending request to a listener — required because the
 * chat panel unmounts on session switches and the card must come back
 * (§3.2). Also imports requests mirrored by other windows first.
 */
export function replayPendingInteractions(listener: RequestListener): void {
  ensureMirrorSubscription();
  syncRemoteRequests(false);
  for (const [, entry] of pending) {
    try { listener(entry.request); } catch { /* ignore */ }
  }
}

/**
 * Clear pending interactions, optionally scoped to one chat session. Every
 * waiter is resolved with `status: 'cancelled'` so Stop unblocks the loop's
 * awaiting tool execute (§3.5). Remote entries are only dropped locally —
 * their owning window manages its own lifecycle.
 */
export function clearAllInteractions(chatSessionId?: string): void {
  const clearedIds: string[] = [];

  for (const [id, entry] of pending) {
    if (chatSessionId && entry.request.chatSessionId !== chatSessionId) continue;
    pending.delete(id);
    entry.timeout?.cancel();

    const answeredAt = Date.now();
    const answer: InteractionAnswer = {
      interactionId: id,
      status: 'cancelled',
      answeredAt,
      latencyMs: answeredAt - entry.createdAt,
    };
    for (const waiter of entry.waiters) {
      try { waiter(answer); } catch { /* ignore */ }
    }
    // External backends must learn their interaction was cancelled.
    if (entry.onResolved) {
      try { entry.onResolved(answer); } catch { /* ignore */ }
    }
    fireResolved(entry.request, answer);

    if (!entry.remote) {
      appendInteractionAudit(buildInteractionAuditRecord(entry.request, answer));
      removeRequestMirror(id);
      writeOutcomeMirror(answer);
      emitInteractionTrace('interaction_resolved', entry.request, answer);
    }
    clearedIds.push(id);
  }

  fireCleared(clearedIds);
}

/**
 * Drop interactions the backend reports as gone (main-process timeout or
 * cancel). Local waiters are resolved as cancelled so the loop never hangs;
 * `onResolved` is NOT called — the backend already moved on.
 */
export function clearInteractionIds(interactionIds: string[]): void {
  const clearedIds: string[] = [];
  for (const id of interactionIds) {
    const entry = pending.get(id);
    if (!entry) continue;
    pending.delete(id);
    entry.timeout?.cancel();

    const answeredAt = Date.now();
    const answer: InteractionAnswer = {
      interactionId: id, status: 'cancelled', answeredAt, latencyMs: answeredAt - entry.createdAt,
    };
    emitInteractionTrace('interaction_resolved', entry.request, answer);
    for (const waiter of entry.waiters) {
      try { waiter(answer); } catch { /* ignore */ }
    }
    fireResolved(entry.request, answer);
    if (!entry.remote) {
      removeRequestMirror(id);
      writeOutcomeMirror(answer);
    }
    clearedIds.push(id);
  }
  fireCleared(clearedIds);
}

export function hasPendingInteraction(interactionId: string): boolean {
  return pending.has(interactionId);
}

/** Test helper. */
export function pendingInteractionCount(): number {
  return pending.size;
}
