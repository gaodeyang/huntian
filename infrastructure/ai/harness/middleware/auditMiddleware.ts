/**
 * Audit middleware (spec.md §3.1 — "the same capability dispatch, permission
 * evaluation and audit middleware as the loop's act stage"). Registered LAST
 * in the driver chain, i.e. OUTERMOST in onActing, so it observes every call
 * — including the ones the permission or plan-mode middleware deny inside it.
 *
 * It records exactly two kinds: 'tool-call' before the inner chain runs and
 * 'tool-result' after (with duration and error flag). Permission decisions
 * are recorded by the permission middleware's onDecision hook instead — one
 * writer per record kind, no duplicates.
 */

import { getGlobalAuditLog, initGlobalAuditLog, type AuditSink } from '../policy/auditLog';
import type { MiddlewareBase } from './types';

export interface AuditMiddlewareOptions {
  /** Injectable for tests; defaults to the global audit log. */
  audit?: AuditSink;
  now?: () => number;
}

export function createAuditMiddleware(options: AuditMiddlewareOptions = {}): MiddlewareBase {
  const now = options.now ?? (() => Date.now());
  return {
    name: 'audit',
    async onActing(ctx, next) {
      const audit = options.audit ?? getGlobalAuditLog() ?? initGlobalAuditLog();
      const base = {
        turnId: ctx.turnId,
        ...(ctx.call.plan ? { planId: ctx.call.plan.planId, stepId: ctx.call.plan.stepId } : {}),
        ...(ctx.subagentId ? { subagentId: ctx.subagentId } : {}),
        capabilityId: ctx.call.capabilityId,
        toolName: ctx.call.toolName,
        toolCallId: ctx.call.toolCallId,
        ...(ctx.call.target ? { target: ctx.call.target } : {}),
      };
      audit?.record(ctx.chatSessionId, { ...base, kind: 'tool-call', args: ctx.call.args });
      const startedAt = now();
      try {
        const outcome = await next();
        audit?.record(ctx.chatSessionId, {
          ...base,
          kind: 'tool-result',
          resultPreview: outcome.preview,
          isError: outcome.isError,
          durationMs: now() - startedAt,
        });
        return outcome;
      } catch (err) {
        audit?.record(ctx.chatSessionId, {
          ...base,
          kind: 'tool-result',
          isError: true,
          resultPreview: err instanceof Error ? err.message : String(err),
          durationMs: now() - startedAt,
        });
        throw err;
      }
    },
  };
}
