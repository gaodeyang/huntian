/**
 * Codex App Server interactions — an adapter over the generic interaction gate.
 *
 * The wire protocol is unchanged: the main process delivers typed interactions
 * over IPC and responses go back IPC-first through `respond()`. The pending
 * registry moved into shared/interaction/gate.ts (docs/huntian/interactions.md
 * §8.3):
 *
 *  - Approvals (command / file-change / permissions) become `confirm`
 *    interactions via approvalGate's registerExternalApproval — the legacy
 *    resolution shape is translated at that boundary and nowhere else.
 *  - User-input becomes a `select` interaction carrying the Codex question
 *    array verbatim (metadata.codex) so the generic card can render it.
 *
 * The local `pendingInteractions` map remains as the wire bookkeeping: it
 * tracks what the main process has delivered, gates the re-registration
 * retry after a failed IPC response, and drives replay for the Codex-specific
 * listeners.
 */

import { registerExternalApproval } from './approvalGate';
import {
  clearInteractionIds,
  hasPendingInteraction,
  onInteractionResolved,
  registerExternalInteraction,
  resolveInteraction,
  type InteractionRequest,
} from './interaction/gate';

export type CodexApprovalDecision = 'once' | 'session' | 'reject' | 'cancel';
export type CodexCommandApprovalDecision =
  | 'accept'
  | 'acceptForSession'
  | 'decline'
  | 'cancel'
  | Record<string, unknown>;

export interface CodexUserInputQuestion {
  id: string;
  header: string;
  question: string;
  isOther: boolean;
  isSecret: boolean;
  options: Array<{ label: string; description: string }> | null;
}

export type CodexAppServerInteraction =
  | {
      interactionId: string;
      source: 'codex-app-server';
      kind: 'command' | 'file-change' | 'permissions';
      requestId: string;
      chatSessionId: string;
      itemId?: string;
      toolName: string;
      args: Record<string, unknown>;
      availableDecisions?: CodexCommandApprovalDecision[];
    }
  | {
      interactionId: string;
      source: 'codex-app-server';
      kind: 'user-input';
      requestId: string;
      chatSessionId: string;
      itemId?: string;
      questions: CodexUserInputQuestion[];
      autoResolutionMs?: number | null;
    };

type InteractionListener = (interaction: CodexAppServerInteraction) => void;
type ClearedListener = (interactionIds: string[]) => void;

/** Wire bookkeeping: every interaction the main process has delivered. */
const pendingInteractions = new Map<string, CodexAppServerInteraction>();
const listeners = new Set<InteractionListener>();
const clearedListeners = new Set<ClearedListener>();

function notifyCleared(interactionIds: string[]): void {
  if (interactionIds.length === 0) return;
  for (const listener of clearedListeners) {
    try { listener(interactionIds); } catch { /* ignore listener failures */ }
  }
}

let clearedSyncInstalled = false;

/**
 * Keep the wire bookkeeping in step with gate resolutions this module did
 * not initiate (a scoped Stop, a main-process cancel routed through the
 * gate). Answered entries are skipped on purpose: respond() owns that
 * lifecycle, and the bookkeeping must still hold the id when a failed IPC
 * response decides whether to re-register the approval card.
 */
function ensureClearedSync(): void {
  if (clearedSyncInstalled) return;
  clearedSyncInstalled = true;
  onInteractionResolved((interaction, answer) => {
    if (answer.status === 'answered') return;
    if (pendingInteractions.delete(interaction.interactionId)) {
      notifyCleared([interaction.interactionId]);
    }
  });
}

function toUserInputInteractionRequest(
  interaction: Extract<CodexAppServerInteraction, { kind: 'user-input' }>,
): InteractionRequest {
  return {
    interactionId: interaction.interactionId,
    kind: 'select',
    source: 'codex-app-server',
    backend: 'external-sdk',
    chatSessionId: interaction.chatSessionId || 'global',
    title: interaction.questions[0]?.question || 'Codex user input',
    questions: interaction.questions,
    // The main process owns the auto-resolution timer (autoResolutionMs);
    // no local timeoutMs here.
    persistence: 'turn',
    metadata: { codex: interaction },
  };
}

function registerCodexApproval(
  interaction: Extract<CodexAppServerInteraction, { kind: 'command' | 'file-change' | 'permissions' }>,
  opts?: { force?: boolean },
): void {
  const allowSession = interaction.kind === 'command'
    ? interaction.availableDecisions?.includes('acceptForSession') === true
    : true;
  registerExternalApproval({
    toolCallId: interaction.interactionId,
    itemId: interaction.itemId,
    toolName: interaction.toolName,
    args: interaction.args,
    chatSessionId: interaction.chatSessionId,
    source: 'codex-app-server',
    approvalType: interaction.kind,
    allowSession,
  }, (resolution) => {
    const decision: CodexApprovalDecision = resolution.cancelled
      ? 'cancel'
      : resolution.approved
        ? resolution.scope
        : 'reject';
    void respondCodexApproval(interaction.interactionId, decision).catch((error) => {
      console.error('[Codex App Server] Failed to respond to approval:', error);
      // The drained gate entry left a mirrored outcome behind; force is the
      // only way the re-registration can bring the card back.
      if (pendingInteractions.has(interaction.interactionId)) {
        registerCodexApproval(interaction, { force: true });
      }
    });
  }, opts);
}

let bridgeInstallCount = 0;
let bridgeTeardown: (() => void) | null = null;

function installCodexAppServerInteractionBridge(): () => void {
  const bridge = (window as unknown as {
    huntian?: {
      onCodexAppServerInteractionRequest?: (
        cb: (payload: CodexAppServerInteraction) => void,
      ) => () => void;
      onCodexAppServerInteractionCleared?: (
        cb: (payload: { interactionIds: string[] }) => void,
      ) => () => void;
    };
  }).huntian;
  if (!bridge?.onCodexAppServerInteractionRequest) return () => {};
  ensureClearedSync();

  const unsubscribeRequest = bridge.onCodexAppServerInteractionRequest((interaction) => {
    if (!interaction?.interactionId) return;
    pendingInteractions.set(interaction.interactionId, interaction);
    if (interaction.kind !== 'user-input') {
      registerCodexApproval(interaction);
      return;
    }
    // Force: a duplicate delivery replaces the gate entry so the registry
    // and the wire bookkeeping never diverge (legacy overwrote its map and
    // re-notified unconditionally — the listener loop below preserves that).
    registerExternalInteraction(
      toUserInputInteractionRequest(interaction),
      () => {},
      { force: true },
    );
    for (const listener of listeners) {
      try { listener(interaction); } catch { /* ignore listener failures */ }
    }
  });
  const unsubscribeCleared = bridge.onCodexAppServerInteractionCleared?.((payload) => {
    const interactionIds = payload?.interactionIds || [];
    // The gate drop fires the resolved-sync above, which trims the wire
    // bookkeeping and notifies; the sweep afterwards only catches drift
    // (an id this window delivered but the gate no longer holds).
    clearInteractionIds(interactionIds);
    const orphans: string[] = [];
    for (const interactionId of interactionIds) {
      if (pendingInteractions.delete(interactionId)) orphans.push(interactionId);
    }
    notifyCleared(orphans);
  });
  return () => {
    unsubscribeRequest();
    unsubscribeCleared?.();
  };
}

/**
 * App-singleton IPC bridge (same pattern as setupMcpApprovalBridge).
 * Ref-counted so StrictMode remount / accidental multi-mount does not stack
 * ipcRenderer listeners.
 */
export function setupCodexAppServerInteractionBridge(): () => void {
  bridgeInstallCount += 1;
  if (bridgeInstallCount === 1) {
    bridgeTeardown = installCodexAppServerInteractionBridge();
  }
  return () => {
    bridgeInstallCount = Math.max(0, bridgeInstallCount - 1);
    if (bridgeInstallCount === 0) {
      bridgeTeardown?.();
      bridgeTeardown = null;
    }
  };
}

export function onCodexAppServerInteraction(listener: InteractionListener): () => void {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function onCodexAppServerInteractionCleared(listener: ClearedListener): () => void {
  clearedListeners.add(listener);
  return () => { clearedListeners.delete(listener); };
}

export function replayPendingCodexAppServerInteractions(listener: InteractionListener): void {
  for (const interaction of pendingInteractions.values()) {
    if (interaction.kind !== 'user-input') continue;
    try { listener(interaction); } catch { /* ignore listener failures */ }
  }
}

async function respond(payload: Record<string, unknown>): Promise<void> {
  const interactionId = String(payload.interactionId || '');
  if (!interactionId) return;
  const bridge = (window as unknown as {
    huntian?: {
      respondCodexAppServerInteraction?: (
        response: Record<string, unknown>,
      ) => Promise<unknown>;
    };
  }).huntian;
  if (!bridge?.respondCodexAppServerInteraction) {
    throw new Error('Codex App Server interaction bridge is unavailable');
  }
  const result = await bridge.respondCodexAppServerInteraction(payload) as { ok?: boolean; error?: string } | undefined;
  if (result?.ok === false) {
    throw new Error(result.error || 'Failed to respond to Codex App Server interaction');
  }
  // The wire answer is shipped; now retire the local card. An approval's
  // gate entry was already drained by resolveApproval, so this only bites
  // for user-input answers (resolved as answered) or drifted entries.
  if (hasPendingInteraction(interactionId)) {
    const answers = payload.answers as Record<string, { answers: string[] }> | undefined;
    if (answers) {
      resolveInteraction({
        interactionId,
        status: 'answered',
        answers,
        answeredAt: Date.now(),
      });
    } else {
      clearInteractionIds([interactionId]);
    }
  }
  if (pendingInteractions.delete(interactionId)) {
    notifyCleared([interactionId]);
  }
}

export function respondCodexApproval(
  interactionId: string,
  decision: CodexApprovalDecision,
): Promise<void> {
  return respond({ interactionId, decision });
}

export function respondCodexUserInput(
  interactionId: string,
  answers: Record<string, { answers: string[] }>,
): Promise<void> {
  return respond({ interactionId, answers });
}
