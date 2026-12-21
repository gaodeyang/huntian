import { useCallback, useSyncExternalStore } from 'react';
import { globalTraceStore } from '../../infrastructure/ai/harness/traceStore';
import type { ApprovalRequest } from '../../infrastructure/ai/shared/approvalGate';
import type { InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';

export function useAgentLivePhase(sessionId: string | null | undefined) {
  const subscribe = useCallback((notify: () => void) => sessionId
    ? globalTraceStore.subscribePhase(sessionId, notify) : () => {}, [sessionId]);
  const snapshot = () => sessionId ? globalTraceStore.getPhase(sessionId) : undefined;
  return useSyncExternalStore(subscribe, snapshot, snapshot);
}

/** A saved `running` message is not proof that a request still needs an answer. */
export function getAgentWaitingState(
  sessionId: string | null | undefined,
  pending: Iterable<InteractionRequest>,
) {
  if (!sessionId) return null;
  const requests: InteractionRequest[] = [];
  const approvals = new Map<string, ApprovalRequest>();
  for (const request of pending) {
    if (request.chatSessionId !== sessionId || request.source !== 'huntian'
      || request.backend === 'external-sdk') continue;
    if (request.kind === 'confirm') {
      const approval = request.metadata?.approval as ApprovalRequest | undefined;
      if (!approval || approval.toolCallId !== request.interactionId
        || (approval.chatSessionId && approval.chatSessionId !== sessionId)) continue;
      approvals.set(request.interactionId, approval);
    }
    requests.push(request);
  }
  if (!requests.length) return null;
  const first = requests[0];
  return {
    requests,
    approvals,
    kind: first.kind === 'confirm' || first.kind === 'plan-approval' ? 'approval' : 'input',
  } as const;
}
