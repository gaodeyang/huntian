import { requestApproval as defaultRequestApproval } from '../../shared/approvalGate';
import {
  toPermissionMode,
  type PermissionEngine,
  type PermissionMode,
} from '../policy/permissionEngine';
import type { AgentBackend } from '../types';
import type { AIPermissionMode } from '../../types';
import type { ActingOutcome, MiddlewareBase } from './types';

export interface PermissionMiddlewareOptions {
  engine: PermissionEngine;
  permissionMode: AIPermissionMode | PermissionMode;
  /** Injectable for tests; defaults to the shared approval gate. */
  requestApproval?: typeof defaultRequestApproval;
  backend?: AgentBackend;
}

function denial(reason: string): ActingOutcome {
  return {
    output: { type: 'execution-denied', reason },
    isError: true,
    preview: reason,
  };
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
  } = options;

  return {
    name: 'permission',
    async onActing(ctx, next) {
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
        return denial(decision.reason);
      }

      if (decision.behavior === 'ask') {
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
        if (!approved) return denial('User denied tool execution.');
      }

      return next();
    },
  };
}
