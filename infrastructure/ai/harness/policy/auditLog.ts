/**
 * Renderer-side execution audit (spec.md §3.1, huntianAgent.md §sessions and
 * §exports). The trace store is volatile UI state; this module is the durable
 * record: every tool call, permission decision, plan/approval transition and
 * step boundary of a policy-ops turn is appended — redacted and size-capped —
 * to `memory/audit/<chatSessionId>.ndjson` through the main-process audit
 * store, which rotates at 10 MB and prunes after 90 days.
 *
 * Invariants:
 * - `seq` is monotonic per chat session and survives restarts: the first
 *   append of a window re-seeds from the on-disk maximum (async, before the
 *   first batch lands — records queued meanwhile keep their order).
 * - The model cannot forge an audit record: records are written by harness
 *   middleware and sinks, never by a tool the model calls.
 * - Redaction happens HERE, on the way in: args go through
 *   `redactSecretsInValueForModel`, previews/messages through
 *   `redactSecretsForModel`, and both are length-capped so a single record
 *   can never grow unbounded.
 * - The audit outlives the chat: `clear()` drops in-memory state only (after
 *   draining pending records) — the ndjson file deliberately survives
 *   session deletion.
 *
 * Multi-window note: seq is seeded once per window per session. Concurrent
 * writers to the same audit file are not expected — plan ownership (spec.md
 * §3.1) means exactly one window drives an executing plan — so a stale seed
 * collision is accepted rather than paying a re-read per append.
 */

import type { ModelMessage } from 'ai';

import { huntianBridge } from '../../../services/huntianBridge';
import {
  redactSecretsForModel,
  redactSecretsInValueForModel,
} from '../modelSecretRedaction';

export type AuditKind =
  | 'plan'
  | 'step-start'
  | 'step-end'
  | 'rollout'
  | 'tool-call'
  | 'tool-result'
  | 'permission-decision'
  | 'approval'
  | 'error'
  | 'export';

/**
 * The transitions a `kind: 'rollout'` record names, written by the rollout
 * registry — the single writer, so a transition triggered by the fleet
 * capabilities, the rollout card or the scheduler is recorded exactly once.
 * `host-end` carries `isError` for a machine that did not succeed, and the
 * closing record carries the phase the rollout ended on.
 */
export type RolloutAuditStatus =
  | 'started'
  | 'host-start'
  | 'host-end'
  | 'gate-passed'
  | 'gate-failed'
  | 'paused'
  | 'resumed'
  | 'aborted'
  | 'completed'
  | 'failed'
  | 'rolling_back'
  | 'rolled_back';

/** The persisted ndjson line (main-side type: HuntianAgentAuditRecord). */
export type AuditRecord = {
  id: string;
  chatSessionId: string;
  /** Monotonic per chatSessionId; -1 until the record's batch has drained. */
  seq: number;
  at: number;
  kind: AuditKind;
  turnId?: string;
  planId?: string;
  stepId?: string;
  /** The fleet rollout a `kind: 'rollout'` record belongs to. */
  rolloutId?: string;
  /** Host group the rollout was aimed at, when it was aimed at one. */
  groupPath?: string;
  /** Batch index inside the step's rollout; the canary batch, if any, is 0. */
  batch?: number;
  /** Set when the record was produced by a subagent (spec.md §7). */
  subagentId?: string;
  capabilityId?: string;
  toolName?: string;
  toolCallId?: string;
  target?: { sessionId?: string; hostId?: string; hostname?: string };
  /** Redacted args; absent in favor of argsTruncated when oversized. */
  args?: Record<string, unknown>;
  /** Redacted serialized args, capped — replaces `args` when it overflows. */
  argsTruncated?: string;
  /** Redacted + capped result text. */
  resultPreview?: string;
  decision?: {
    behavior: string;
    ruleId?: string;
    source?: string;
    reason: string;
    approval?: 'approved' | 'denied';
  };
  /**
   * Plan status, step terminal status, rollout transition (`RolloutAuditStatus`),
   * or an approval decision word.
   */
  status?: string;
  durationMs?: number;
  isError?: boolean;
  /** Redacted + capped human-readable detail (error text, failure reason…). */
  message?: string;
};

/** What callers hand to `record()`; id/seq/at are filled in by the log. */
export type AuditInput = Omit<AuditRecord, 'id' | 'chatSessionId' | 'seq' | 'at'> & {
  at?: number;
};

/** The minimal surface sinks (middleware, scheduler, approval) depend on. */
export interface AuditSink {
  record(chatSessionId: string, input: AuditInput): void;
}

export interface AuditBridge {
  append(
    chatSessionId: string,
    records: AuditRecord[],
  ): Promise<{ ok: boolean; appended?: number; error?: string }>;
  read(
    chatSessionId: string,
  ): Promise<{ ok: boolean; records?: Array<Record<string, unknown>>; error?: string }>;
  exportBundle(
    chatSessionId: string,
  ): Promise<{ ok: boolean; filePath?: string; recordCount?: number; error?: string }>;
}

export interface RendererAuditLog extends AuditSink {
  /**
   * Enqueues a record; returns it for convenience. `seq`/`id` stay -1/'' on
   * the returned object until the batch drains (`flush()` awaits that).
   */
  record(chatSessionId: string, input: AuditInput): AuditRecord;
  /** Resolves once every record enqueued so far has been handed to the bridge. */
  flush(chatSessionId: string): Promise<void>;
  /** Flushes, then asks main to write the export bundle (self-audited there). */
  exportAudit(chatSessionId: string): Promise<{ ok: boolean; filePath?: string; recordCount?: number; error?: string }>;
  /** Flushes, then reads the durable log back (post-restart replay). */
  readAudit(chatSessionId: string): Promise<AuditRecord[]>;
  /** In-memory tail for UI/inspection; bounded by MAX_RECENT_RECORDS. */
  recent(chatSessionId: string): AuditRecord[];
  /** Drains pending records, then drops in-memory state. The file survives. */
  clear(chatSessionId: string): void;
}

export const MAX_AUDIT_PREVIEW_CHARS = 2000;
export const MAX_AUDIT_ARGS_CHARS = 4000;
export const MAX_RECENT_RECORDS = 500;

interface SessionAuditState {
  /** Resolves to (max on-disk seq) + 1; 0 when the file is missing/failed. */
  seeded: Promise<number>;
  nextSeq: number;
  pending: AuditRecord[];
  chain: Promise<void>;
  recent: AuditRecord[];
}

export interface RendererAuditLogOptions {
  bridge: AuditBridge;
  now?: () => number;
}

function capText(text: string, max: number): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

function safeStringify(value: unknown): string {
  try {
    return JSON.stringify(value) ?? String(value);
  } catch {
    return String(value);
  }
}

function maxSeqOnDisk(records: Array<Record<string, unknown>>): number {
  let max = -1;
  for (const record of records) {
    if (typeof record.seq === 'number' && record.seq > max) max = record.seq;
  }
  return max;
}

/** Applies the redaction funnel + size caps to every model-adjacent field. */
function redactInput(chatSessionId: string, input: AuditInput): Partial<AuditRecord> {
  const out: Partial<AuditRecord> = { kind: input.kind };
  const passthrough = [
    'turnId', 'planId', 'stepId', 'rolloutId', 'groupPath', 'batch',
    'capabilityId', 'toolName', 'toolCallId',
    'status', 'durationMs', 'isError',
  ] as const;
  for (const key of passthrough) {
    if (input[key] !== undefined) (out as Record<string, unknown>)[key] = input[key];
  }
  if (input.target) out.target = { ...input.target };
  if (input.decision) {
    out.decision = {
      behavior: input.decision.behavior,
      ...(input.decision.ruleId ? { ruleId: input.decision.ruleId } : {}),
      ...(input.decision.source ? { source: input.decision.source } : {}),
      reason: capText(redactSecretsForModel(input.decision.reason, chatSessionId), MAX_AUDIT_PREVIEW_CHARS),
      ...(input.decision.approval ? { approval: input.decision.approval } : {}),
    };
  }
  if (input.args !== undefined) {
    const redacted = redactSecretsInValueForModel(input.args, chatSessionId);
    const serialized = safeStringify(redacted);
    if (serialized.length > MAX_AUDIT_ARGS_CHARS) {
      out.argsTruncated = capText(serialized, MAX_AUDIT_ARGS_CHARS);
    } else {
      out.args = redacted;
    }
  }
  if (input.resultPreview !== undefined) {
    out.resultPreview = capText(
      redactSecretsForModel(input.resultPreview, chatSessionId),
      MAX_AUDIT_PREVIEW_CHARS,
    );
  }
  if (input.message !== undefined) {
    out.message = capText(redactSecretsForModel(input.message, chatSessionId), MAX_AUDIT_PREVIEW_CHARS);
  }
  return out;
}

export function createRendererAuditLog(options: RendererAuditLogOptions): RendererAuditLog {
  const bridge = options.bridge;
  const now = options.now ?? (() => Date.now());
  const sessions = new Map<string, SessionAuditState>();

  function ensureState(chatSessionId: string): SessionAuditState {
    let state = sessions.get(chatSessionId);
    if (!state) {
      state = {
        seeded: bridge.read(chatSessionId)
          .then(result => (result.ok ? maxSeqOnDisk(result.records ?? []) + 1 : 0))
          .catch(() => 0),
        nextSeq: 0,
        pending: [],
        chain: Promise.resolve(),
        recent: [],
      };
      sessions.set(chatSessionId, state);
    }
    return state;
  }

  async function drain(chatSessionId: string, state: SessionAuditState): Promise<void> {
    if (state.pending.length === 0) return;
    const seed = await state.seeded;
    if (state.nextSeq < seed) state.nextSeq = seed;
    const batch = state.pending.splice(0, state.pending.length);
    for (const record of batch) {
      record.seq = state.nextSeq;
      record.id = `audit_${chatSessionId}_${state.nextSeq}`;
      state.nextSeq += 1;
    }
    try {
      await bridge.append(chatSessionId, batch);
    } catch {
      // Best effort: the ring keeps the records for this window's UI, and the
      // next batch retries the append path (durable audit is a queue, not a
      // transaction — a dead main process kills the renderer anyway).
    }
  }

  function pump(chatSessionId: string, state: SessionAuditState): void {
    state.chain = state.chain
      .then(() => drain(chatSessionId, state))
      .catch(() => {});
  }

  function record(chatSessionId: string, input: AuditInput): AuditRecord {
    const state = ensureState(chatSessionId);
    const record: AuditRecord = {
      id: '',
      chatSessionId,
      seq: -1,
      at: input.at ?? now(),
      kind: input.kind,
      ...redactInput(chatSessionId, input),
    };
    state.pending.push(record);
    state.recent.push(record);
    if (state.recent.length > MAX_RECENT_RECORDS) {
      state.recent.splice(0, state.recent.length - MAX_RECENT_RECORDS);
    }
    pump(chatSessionId, state);
    return record;
  }

  async function flush(chatSessionId: string): Promise<void> {
    const state = sessions.get(chatSessionId);
    if (!state) return;
    // Chain one more drain so records enqueued synchronously before this
    // flush are covered, then await the whole chain.
    pump(chatSessionId, state);
    await state.chain;
  }

  return {
    record,
    flush,
    async exportAudit(chatSessionId) {
      await flush(chatSessionId);
      try {
        const result = await bridge.exportBundle(chatSessionId);
        return {
          ok: result.ok,
          ...(result.filePath !== undefined ? { filePath: result.filePath } : {}),
          ...(result.recordCount !== undefined ? { recordCount: result.recordCount } : {}),
          ...(result.error !== undefined ? { error: result.error } : {}),
        };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    },
    async readAudit(chatSessionId) {
      await flush(chatSessionId);
      try {
        const result = await bridge.read(chatSessionId);
        if (!result.ok) return [];
        return (result.records ?? []) as AuditRecord[];
      } catch {
        return [];
      }
    },
    recent: chatSessionId => [...(sessions.get(chatSessionId)?.recent ?? [])],
    clear(chatSessionId) {
      const state = sessions.get(chatSessionId);
      sessions.delete(chatSessionId);
      if (!state) return;
      // Detached final drain: pending records still land — the audit file
      // deliberately survives chat deletion (huntianAgent.md §sessions).
      state.chain = state.chain
        .then(() => drain(chatSessionId, state))
        .catch(() => {});
    },
  };
}

/**
 * Rebuilds a tool-call/tool-result message transcript from audit records —
 * the context re-feed half of replay (plan §4.8). Pairing is by toolCallId;
 * a call without a recorded result gets an explicit placeholder so the
 * tool_use/tool_result invariant holds. Re-EXECUTION never uses this: it goes
 * through the wave scheduler with freshly issued grants, never stale ones.
 */
export function rebuildMessagesFromAudit(records: AuditRecord[]): ModelMessage[] {
  const results = new Map<string, AuditRecord>();
  for (const record of records) {
    if (record.kind === 'tool-result' && record.toolCallId) results.set(record.toolCallId, record);
  }
  const messages: ModelMessage[] = [];
  for (const record of records) {
    if (record.kind !== 'tool-call' || !record.toolCallId) continue;
    const toolName = record.toolName ?? 'unknown';
    messages.push({
      role: 'assistant',
      content: [{
        type: 'tool-call',
        toolCallId: record.toolCallId,
        toolName,
        input: record.args ?? {},
      }],
    });
    const result = results.get(record.toolCallId);
    messages.push({
      role: 'tool',
      content: [{
        type: 'tool-result',
        toolCallId: record.toolCallId,
        toolName,
        output: { type: 'text', value: result?.resultPreview ?? '(no result recorded)' },
      }],
    });
  }
  return messages;
}

/** Adapts the preload surface; undefined when the audit methods are absent. */
export function createHuntianAuditBridge(): AuditBridge | undefined {
  const bridge = huntianBridge.get();
  if (!bridge) return undefined;
  const { huntianAuditAppend, huntianAuditRead, huntianAuditExport } = bridge;
  if (!huntianAuditAppend || !huntianAuditRead || !huntianAuditExport) return undefined;
  return {
    append: (chatSessionId, records) => huntianAuditAppend(chatSessionId, records),
    read: chatSessionId => huntianAuditRead(chatSessionId),
    exportBundle: chatSessionId => huntianAuditExport(chatSessionId),
  };
}

// --- app-wide singleton -------------------------------------------------------

let globalAuditLog: RendererAuditLog | undefined;

/** Idempotent; undefined when the preload surface lacks the audit methods. */
export function initGlobalAuditLog(): RendererAuditLog | undefined {
  if (!globalAuditLog) {
    const bridge = createHuntianAuditBridge();
    if (!bridge) return undefined;
    globalAuditLog = createRendererAuditLog({ bridge });
  }
  return globalAuditLog;
}

export function getGlobalAuditLog(): RendererAuditLog | undefined {
  return globalAuditLog;
}

export function _resetGlobalAuditLogForTests(): void {
  globalAuditLog = undefined;
}
