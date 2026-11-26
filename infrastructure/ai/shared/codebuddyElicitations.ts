/**
 * CodeBuddy elicitations — an adapter over the generic interaction gate.
 *
 * The wire protocol is unchanged: externalSdkTurnDriver delivers JSON-Schema
 * elicitation requests, and `respondCodebuddyElicitation` ships the answer
 * IPC-first (a failed response keeps the card alive). The pending registry
 * moved into shared/interaction/gate.ts (docs/huntian/interactions.md §8.3):
 * every elicitation is a `form`-kind interaction carrying the registered
 * CodebuddyElicitation (including its requestInstanceId) in metadata.codebuddy.
 *
 * CodeBuddy reuses protocol ids, so registration always forces: a re-delivery
 * replaces the previous instance and re-notifies, exactly like the legacy
 * map overwrite did.
 */

import {
  clearInteractionIds,
  getPendingInteractionRequests,
  onInteractionResolved,
  registerExternalInteraction,
  resolveInteraction,
  type InteractionRequest,
} from './interaction/gate';

export type CodebuddyElicitationAction = 'accept' | 'decline' | 'cancel';

export interface CodebuddyElicitationRequest {
  sessionId?: string;
  toolCallId?: string;
  mode?: string;
  message?: string;
  requestedSchema?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export interface CodebuddyElicitation {
  elicitationId: string;
  chatSessionId: string;
  request: CodebuddyElicitationRequest;
  requestInstanceId?: number;
}

type ElicitationListener = (elicitation: CodebuddyElicitation) => void;
type ClearedListener = (elicitationIds: string[]) => void;

const listeners = new Set<ElicitationListener>();
const clearedListeners = new Set<ClearedListener>();
let nextRequestInstanceId = 0;

function notifyCleared(elicitationIds: string[]): void {
  if (elicitationIds.length === 0) return;
  for (const listener of clearedListeners) {
    try { listener(elicitationIds); } catch { /* ignore listener failures */ }
  }
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function toCodebuddyElicitation(interaction: InteractionRequest): CodebuddyElicitation | undefined {
  if (interaction.kind !== 'form' || interaction.source !== 'codebuddy') return undefined;
  const elicitation = interaction.metadata?.codebuddy;
  return isPlainRecord(elicitation) ? (elicitation as unknown as CodebuddyElicitation) : undefined;
}

function findPendingCodebuddyInteraction(elicitationId: string): InteractionRequest | undefined {
  return getPendingInteractionRequests().find((interaction) => (
    interaction.interactionId === elicitationId && toCodebuddyElicitation(interaction) !== undefined
  ));
}

function pendingCodebuddyElicitations(): CodebuddyElicitation[] {
  const elicitations: CodebuddyElicitation[] = [];
  for (const interaction of getPendingInteractionRequests()) {
    const elicitation = toCodebuddyElicitation(interaction);
    if (elicitation) elicitations.push(elicitation);
  }
  return elicitations;
}

let clearedSyncInstalled = false;

/**
 * Every gate resolution of a codebuddy entry — answered via respond,
 * completed, cleared per chat, or cancelled by Stop — notifies the legacy
 * cleared listeners exactly once from here, so the public functions never
 * notify manually.
 */
function ensureClearedSync(): void {
  if (clearedSyncInstalled) return;
  clearedSyncInstalled = true;
  onInteractionResolved((interaction) => {
    if (!toCodebuddyElicitation(interaction)) return;
    notifyCleared([interaction.interactionId]);
  });
}

function toInteractionRequest(elicitation: CodebuddyElicitation): InteractionRequest {
  const { request } = elicitation;
  return {
    interactionId: elicitation.elicitationId,
    kind: 'form',
    source: 'codebuddy',
    backend: 'external-sdk',
    chatSessionId: elicitation.chatSessionId || 'global',
    ...(request.sessionId ? { sessionId: request.sessionId } : {}),
    ...(request.toolCallId ? { toolCallId: request.toolCallId } : {}),
    title: request.message || 'CodeBuddy elicitation',
    ...(request.requestedSchema ? { schema: request.requestedSchema } : {}),
    // The SDK agent owns the elicitation lifecycle; no local timeoutMs.
    persistence: 'turn',
    metadata: { codebuddy: elicitation },
  };
}

export function registerCodebuddyElicitation(elicitation: CodebuddyElicitation): void {
  if (!elicitation.elicitationId) return;
  ensureClearedSync();
  const registeredElicitation: CodebuddyElicitation = {
    ...elicitation,
    requestInstanceId: ++nextRequestInstanceId,
  };
  // Force: reused protocol ids must replace the previous instance so the
  // gate registry and the rendered card (keyed by requestInstanceId) agree.
  registerExternalInteraction(
    toInteractionRequest(registeredElicitation),
    () => {},
    { force: true },
  );
  for (const listener of listeners) {
    try { listener(registeredElicitation); } catch { /* ignore listener failures */ }
  }
}

export function completeCodebuddyElicitation(notification: Record<string, unknown>): void {
  const elicitationId = String(notification.elicitationId || '');
  if (!elicitationId) return;
  ensureClearedSync();
  if (!findPendingCodebuddyInteraction(elicitationId)) return;
  clearInteractionIds([elicitationId]);
}

export function clearCodebuddyElicitationsForChat(chatSessionId: string): void {
  ensureClearedSync();
  const cleared = pendingCodebuddyElicitations()
    .filter((elicitation) => elicitation.chatSessionId === chatSessionId)
    .map((elicitation) => elicitation.elicitationId);
  clearInteractionIds(cleared);
}

export function onCodebuddyElicitation(listener: ElicitationListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function onCodebuddyElicitationCleared(listener: ClearedListener): () => void {
  clearedListeners.add(listener);
  return () => { clearedListeners.delete(listener); };
}

export function replayPendingCodebuddyElicitations(listener: ElicitationListener): void {
  for (const elicitation of pendingCodebuddyElicitations()) {
    try { listener(elicitation); } catch { /* ignore listener failures */ }
  }
}

export async function respondCodebuddyElicitation(
  elicitationId: string,
  action: CodebuddyElicitationAction,
  content?: Record<string, unknown>,
): Promise<void> {
  const bridge = (window as unknown as {
    huntian?: {
      aiSdkAgentElicitationResponse?: (
        id: string,
        responseAction: CodebuddyElicitationAction,
        responseContent?: Record<string, unknown>,
      ) => Promise<{ ok: boolean; error?: string }>;
    };
  }).huntian;
  if (!bridge?.aiSdkAgentElicitationResponse) {
    throw new Error('CodeBuddy elicitation bridge is unavailable');
  }
  const result = await bridge.aiSdkAgentElicitationResponse(elicitationId, action, content);
  if (!result?.ok) {
    throw new Error(result?.error || 'Failed to answer CodeBuddy elicitation');
  }
  ensureClearedSync();
  // The wire answer is shipped; retire the local card. The gate resolution
  // fires the cleared-sync above, which notifies listeners.
  if (findPendingCodebuddyInteraction(elicitationId)) {
    resolveInteraction({
      interactionId: elicitationId,
      status: action === 'accept' ? 'answered' : action === 'decline' ? 'skipped' : 'cancelled',
      ...(content ? { value: content } : {}),
      answeredAt: Date.now(),
    });
  }
}
