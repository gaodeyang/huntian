/**
 * Interaction audit trail (docs/huntian/interactions.md §7). Every question
 * asked and every answer given is a record — the agent's promise is that
 * every step can be replayed. The durable audit log (policy/auditLog.ts)
 * subscribes via `onInteractionAudit`; the in-memory buffer here is bounded
 * and serves tests plus interim export.
 */

import type {
  InteractionAnswer,
  InteractionKind,
  InteractionRequest,
  InteractionSource,
  InteractionStatus,
  StepDecision,
} from './types';

export interface InteractionAuditRecord {
  id: string;
  chatSessionId: string;
  turnId?: string;
  interactionId: string;
  kind: InteractionKind;
  source: InteractionSource;
  title: string;
  /** The options as offered — not the answer. */
  offered?: Array<{ value: string; label: string }>;
  status: InteractionStatus;
  /** Redacted. Secret fields are masked before the answer reaches here. */
  answer?: unknown;
  /** Plan approval: which steps were approved. */
  decisions?: Record<string, StepDecision>;
  latencyMs?: number;
  at: number;
}

const MAX_INTERACTION_AUDIT_RECORDS = 500;

const records: InteractionAuditRecord[] = [];
type AuditListener = (record: InteractionAuditRecord) => void;
const listeners = new Set<AuditListener>();

let auditCounter = 0;

export function buildInteractionAuditRecord(
  request: InteractionRequest,
  answer: InteractionAnswer,
): InteractionAuditRecord {
  auditCounter += 1;
  const record: InteractionAuditRecord = {
    id: `int-audit-${answer.answeredAt}-${auditCounter}`,
    chatSessionId: request.chatSessionId,
    interactionId: request.interactionId,
    kind: request.kind,
    source: request.source,
    title: request.title,
    status: answer.status,
    at: answer.answeredAt,
  };
  if (request.turnId) record.turnId = request.turnId;
  if (request.options?.length) {
    record.offered = request.options.map(option => ({ value: option.value, label: option.label }));
  }
  const answerValue = answer.value ?? answer.answers;
  if (answerValue !== undefined) record.answer = answerValue;
  if (answer.decisions) record.decisions = answer.decisions;
  if (answer.latencyMs !== undefined) record.latencyMs = answer.latencyMs;
  return record;
}

export function appendInteractionAudit(record: InteractionAuditRecord): void {
  records.push(record);
  while (records.length > MAX_INTERACTION_AUDIT_RECORDS) records.shift();
  for (const listener of listeners) {
    try { listener(record); } catch { /* ignore listener errors */ }
  }
}

/** Subscribe to appended records; the durable audit log uses this hook. */
export function onInteractionAudit(listener: AuditListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function getInteractionAuditRecords(chatSessionId?: string): InteractionAuditRecord[] {
  if (!chatSessionId) return [...records];
  return records.filter(record => record.chatSessionId === chatSessionId);
}

/** Test helper — the bounded buffer has no production clear path. */
export function clearInteractionAudit(): void {
  records.length = 0;
}
