import type { AgentEvent } from '../../types';
import { getBackendDescriptor } from '../../backendRegistry';
import type { PolicyOpsTurnInput, TurnDriver, TurnDriverContext } from '../types';

const descriptor = getBackendDescriptor('policy-ops');

/**
 * Phase 1 skeleton: the driver is registered and produces a trivial reply.
 * Phase 2 replaces the body with the self-written loop over `model.doStream()`
 * (see docs/huntian/spec.md §10).
 */
export class PolicyOpsTurnDriver implements TurnDriver {
  readonly backend = 'policy-ops' as const;

  async run(input: import('../types').TurnInput, ctx: TurnDriverContext): Promise<void> {
    if (input.backend !== 'policy-ops') {
      throw new Error('PolicyOpsTurnDriver received non-policy-ops input');
    }
    await runPolicyOpsTurn(input, ctx);
  }

  abort(): void {
    // Abort is handled via AbortSignal on the turn input.
  }
}

const PLACEHOLDER_REPLY =
  '混天 huntian-AI agent is online. The policy-executing loop (plan-first, '
  + 'rule-based permissions, replayable audit) lands in the next phase — '
  + 'this is the Phase 1 skeleton reply.';

async function runPolicyOpsTurn(input: PolicyOpsTurnInput, ctx: TurnDriverContext): Promise<void> {
  const sessionId = input.chatSessionId;
  const { ui, context } = input;

  ui.setStreamingForScope(sessionId, true);
  try {
    if (input.signal.aborted) return;

    const callId = `policy-ops-call-${ctx.turnId}`;
    ctx.emit({
      id: `model-call-start-${callId}`,
      type: 'model_call_start',
      callId,
      modelId: context.activeModelId || context.activeProvider?.defaultModel || 'policy-ops',
      providerId: context.activeProvider?.providerId,
    } as AgentEvent);

    ctx.emit({
      id: `model-delta-${callId}`,
      type: 'model_delta',
      text: PLACEHOLDER_REPLY,
    } as AgentEvent);

    ui.updateMessageById(sessionId, input.assistantMsgId, msg => ({
      ...msg,
      content: PLACEHOLDER_REPLY,
    }));
  } catch (err) {
    ui.reportStreamError(sessionId, input.signal, err);
  } finally {
    ui.updateLastMessage(sessionId, msg => (msg.statusText ? { ...msg, statusText: '' } : msg));
    ui.setStreamingForScope(sessionId, false);
    context.autoTitleSession(sessionId, context.titleText ?? input.userText);
  }
}

export const policyOpsTurnDriver = new PolicyOpsTurnDriver();
export const POLICY_OPS_DISPLAY_NAME = descriptor.displayName ?? '混天 huntian-AI';
