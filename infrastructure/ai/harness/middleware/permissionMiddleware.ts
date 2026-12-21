import { requestApproval as defaultRequestApproval } from '../../shared/approvalGate';
import {
  toPermissionMode,
  type PermissionDecision,
  type PermissionEngine,
  type PermissionMode,
} from '../policy/permissionEngine';
import type { AgentBackend } from '../types';
import type { AIPermissionMode } from '../../types';
import type { ActingContext, ActingOutcome, MiddlewareBase } from './types';

/** One fired event per final decision — the audit trail's 'permission-decision'. */
export interface PermissionDecisionEvent {
  decision: PermissionDecision;
  /** Present when the decision was ASK and the approval gate resolved. */
  approval?: 'approved' | 'denied';
}

export interface PermissionMiddlewareOptions {
  engine: PermissionEngine;
  permissionMode: AIPermissionMode | PermissionMode;
  /** Injectable for tests; defaults to the shared approval gate. */
  requestApproval?: typeof defaultRequestApproval;
  backend?: AgentBackend;
  /** Audit hook: fires for every final decision (allow, deny, ask resolution). */
  onDecision?: (ctx: ActingContext, event: PermissionDecisionEvent) => void;
  /**
   * What the operator already approved, for a turn nobody is watching.
   *
   * A call inside the scope is allowed without a card, and a call outside it is
   * refused rather than asked — there is nobody to ask. The scope is the whole
   * authority: without it, every write asks, and a turn with no transcript to
   * render the card in would wait for an answer that never comes.
   */
  scopeGrant?: {
    planId: string;
    stepId: string;
    /** The machine the turn may touch. */
    hostId: string;
    /** The capabilities it may use on it. */
    capabilityIds: readonly string[];
  };
}

function denial(reason: string): ActingOutcome {
  return {
    output: { type: 'execution-denied', reason },
    isError: true,
    preview: reason,
  };
}

/**
 * Whether a call is inside the approved scope.
 *
 * The machine is matched on the host the call resolved to, and the capability
 * on the id the call was made under: a turn may use the capabilities it was
 * given, on the machine it was given, and nothing else.
 */
function isInsideScope(
  scopeGrant: NonNullable<PermissionMiddlewareOptions['scopeGrant']>,
  ctx: ActingContext,
): boolean {
  if (ctx.call.target?.hostId !== scopeGrant.hostId) return false;
  return scopeGrant.capabilityIds.includes(ctx.call.capabilityId);
}

/**
 * Evaluates the permission engine before each tool call (docs/huntian/arch.md
 * — "Shipped middleware"). ALLOW → delegate to the executor; DENY → synthetic
 * execution-denied result with no card; ASK → await the approval gate inside
 * the loop (the turn stays alive, AGENT_TURN_BUSY still holds).
 *
 * Grant coexistence: the gate's `requestApproval` consults the legacy grant
 * store itself — EXCEPT for self-check-driven asks, which are bypass-immune
 * and pass `skipGrantCheck` so no stored "always allow" can satisfy them.
 */
export function createPermissionMiddleware(options: PermissionMiddlewareOptions): MiddlewareBase {
  const {
    engine,
    requestApproval = defaultRequestApproval,
    backend = 'policy-ops',
    scopeGrant,
  } = options;

  return {
    name: 'permission',
    async onActing(ctx, next) {
      // Stop drains existing cards only. A queued call must not open a new one.
      if (ctx.abortSignal.aborted) return denial('Tool call cancelled.');
      const mode = toPermissionMode(ctx.permissionMode ?? options.permissionMode);
      const decision = engine.evaluate({
        toolName: ctx.call.toolName,
        capabilityId: ctx.call.capabilityId,
        args: ctx.call.args,
        policy: ctx.call.policy,
        sessionId: ctx.call.target?.sessionId,
        hostId: ctx.call.target?.hostId,
        hostname: ctx.call.target?.hostname,
        chatSessionId: ctx.chatSessionId,
        external: ctx.call.external,
        plan: ctx.call.plan,
      }, mode);

      if (decision.behavior === 'deny') {
        options.onDecision?.(ctx, { decision });
        return denial(decision.reason);
      }

      if (decision.behavior === 'ask') {
        // An approved scope settles the question the operator already answered:
        // the card said "this machine", so a call on that machine is allowed.
        if (scopeGrant) {
          // A self-check ask is bypass-immune: no scope may satisfy it. There
          // is nobody to ask, so it is refused rather than asked.
          if (decision.source === 'self-check') {
            options.onDecision?.(ctx, { decision });
            return denial(decision.reason);
          }
          if (isInsideScope(scopeGrant, ctx)) {
            const settled = { ...decision, behavior: 'allow' as const, source: 'plan-grant' as const };
            options.onDecision?.(ctx, { decision: settled });
            return next();
          }
          options.onDecision?.(ctx, { decision });
          return denial(
            `This turn may only work on the machine the plan approved (${scopeGrant.hostId}), `
            + `using ${scopeGrant.capabilityIds.join(', ')}.`,
          );
        }

        const approved = await requestApproval(
          ctx.call.toolCallId,
          ctx.call.toolName,
          ctx.call.args,
          ctx.chatSessionId,
          undefined,
          ctx.call.capabilityId,
          backend,
          ...(decision.source === 'self-check' ? [{ skipGrantCheck: true } as const] : []),
        );
        options.onDecision?.(ctx, { decision, approval: approved ? 'approved' : 'denied' });
        if (ctx.abortSignal.aborted) return denial('Tool call cancelled.');
        if (!approved) return denial('User denied tool execution.');
        return next();
      }

      options.onDecision?.(ctx, { decision });
      return next();
    },
  };
}
