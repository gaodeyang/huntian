/**
 * approvalGate — the approval facade over the generic interaction gate.
 *
 * Public API, event shapes, and grant semantics are unchanged; the pending
 * registry moved into shared/interaction/gate.ts (docs/huntian/interactions.md
 * §8.1). Every approval lives in the gate as a `confirm`-kind interaction
 * carrying the original ApprovalRequest in `metadata.approval`:
 *
 *  - Catty / policy-ops tool approvals: requestApproval() → requestInteraction()
 *    (local pull; the gate owns the two-window idle/hard-deadline timers —
 *    same math approvalGate used to arm itself).
 *  - Codex app-server approvals: registerExternalApproval() (push; the main
 *    process owns the timer, so no local timeoutMs).
 *  - MCP approvals: setupMcpApprovalBridge() (push; main-process timer, and
 *    resolution is IPC-first in resolveApproval).
 *
 * The grants stack, approval trace events, and the MCP IPC-first resolution
 * ordering live here — the gate stays permission-agnostic. Answered approvals
 * never fire cleared listeners (the UI drops its own card), matching the
 * pre-adapter behavior; timeout and cancellation do.
 */

import { CATTY_APPROVAL_TIMEOUT_MS } from './approvalConstants';
import { localStorageAdapter } from '../../persistence/localStorageAdapter';
import { STORAGE_KEY_AI_PERMISSION_GRANTS } from '../../config/storageKeys';
import { globalTraceStore } from '../harness/traceStore';
import type { AgentBackend } from '../harness/types';
import {
  getActivePermissionGrants,
  matchPermissionGrant,
  resolveCapabilityId,
  sanitizePermissionGrants,
  setActivePermissionGrants,
  type PermissionGrantRule,
} from '../harness/permissionGrants';
import {
  clearAllInteractions,
  clearInteractionIds,
  getPendingInteractionRequests,
  hasPendingInteraction,
  onInteractionRequested,
  onInteractionResolved,
  onInteractionsCleared,
  registerExternalInteraction,
  replayPendingInteractions,
  requestInteraction,
  resolveInteraction,
  reviewInteraction,
  type InteractionAnswer,
  type InteractionRequest,
} from './interaction/gate';

export interface ApprovalRequest {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Optional chat session scope — used to clear only relevant approvals on stop */
  chatSessionId?: string;
  capabilityId?: string;
  source?: 'catty' | 'mcp' | 'codex-app-server';
  /** Harness backend that raised the request; falls back to `source` mapping. */
  backend?: AgentBackend;
  approvalType?: 'command' | 'file-change' | 'permissions';
  itemId?: string;
  allowSession?: boolean;
  target?: { sessionId: string; hostId: string; label: string; hostname: string };
}

export interface ResolveApprovalOptions {
  approved: boolean;
  persistGrant?: PermissionGrantRule;
  persistGrants?: PermissionGrantRule[];
  scope?: 'once' | 'session';
  cancelled?: boolean;
}

export type ApprovalResolution = {
  approved: boolean;
  scope: 'once' | 'session';
  cancelled: boolean;
};

export type GrantPersister = (rule: PermissionGrantRule) => void;

let grantPersister: GrantPersister | null = null;
const grantPersisterStack: GrantPersister[] = [];

function refreshPermissionGrantsFromStorage(): void {
  if (typeof window === 'undefined') return;
  setActivePermissionGrants(
    sanitizePermissionGrants(localStorageAdapter.read<unknown>(STORAGE_KEY_AI_PERMISSION_GRANTS)),
  );
}

export function setGrantPersister(persister: GrantPersister | null): void {
  grantPersisterStack.length = 0;
  if (persister) {
    grantPersisterStack.push(persister);
  }
  grantPersister = persister;
}

/** Register a grant persister; supports multiple mounted AI panels via a stack. */
export function registerGrantPersister(persister: GrantPersister): () => void {
  grantPersisterStack.push(persister);
  grantPersister = persister;
  return () => {
    const idx = grantPersisterStack.lastIndexOf(persister);
    if (idx >= 0) {
      grantPersisterStack.splice(idx, 1);
    }
    grantPersister = grantPersisterStack[grantPersisterStack.length - 1] ?? null;
  };
}

// --- gate adapter plumbing -----------------------------------------------------

/** Gate interaction ids owned by this facade (entries carrying metadata.approval). */
const approvalInteractionIds = new Set<string>();

// Subscribers for approval request events (UI listens here)
type ApprovalRequestListener = (request: ApprovalRequest) => void;
const listeners = new Set<ApprovalRequestListener>();

// Subscribers for approval cleared/removed events (UI listens to clean up cards)
type ApprovalClearedListener = (toolCallIds: string[]) => void;
const clearedListeners = new Set<ApprovalClearedListener>();

let approvalEventCounter = 0;

function nextApprovalEventId(prefix: string): string {
  approvalEventCounter += 1;
  return `${prefix}-${Date.now()}-${approvalEventCounter}`;
}

function emitApprovalEvent(
  type: 'approval_requested' | 'approval_resolved',
  request: ApprovalRequest,
  extra?: { outcome?: 'approved' | 'denied' | 'timeout'; persistedGrantId?: string },
): void {
  const sessionId = request.chatSessionId ?? 'global';
  const base = {
    sessionId,
    chatSessionId: request.chatSessionId,
    backend: request.backend
      ?? (request.source === 'codex-app-server' ? 'external-sdk' as const : 'catty' as const),
    timestamp: Date.now(),
    toolCallId: request.toolCallId,
    toolName: request.toolName,
  };

  if (type === 'approval_requested') {
    globalTraceStore.append({
      ...base,
      id: nextApprovalEventId('approval-requested'),
      type: 'approval_requested',
      args: request.args,
    });
    return;
  }

  globalTraceStore.append({
    ...base,
    id: nextApprovalEventId('approval-resolved'),
    type: 'approval_resolved',
    outcome: extra?.outcome ?? 'denied',
    persistedGrantId: extra?.persistedGrantId,
  });
}

function isGrantedByRules(request: ApprovalRequest): boolean {
  refreshPermissionGrantsFromStorage();
  const capabilityId = request.capabilityId ?? resolveCapabilityId(request.toolName);
  return matchPermissionGrant(getActivePermissionGrants(), {
    capabilityId,
    chatSessionId: request.chatSessionId,
    sessionId: typeof request.args.sessionId === 'string' ? request.args.sessionId : undefined,
    args: request.args,
  }) !== null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

/** Recover the original ApprovalRequest from a gate interaction, if it is one. */
function toApprovalRequest(interaction: InteractionRequest): ApprovalRequest | undefined {
  const approval = interaction.metadata?.approval;
  return isPlainRecord(approval) ? (approval as unknown as ApprovalRequest) : undefined;
}

function findPendingApprovalInteraction(toolCallId: string): InteractionRequest | undefined {
  return getPendingInteractionRequests().find((interaction) => (
    interaction.interactionId === toolCallId
    && interaction.kind === 'confirm'
    && isPlainRecord(interaction.metadata?.approval)
  ));
}

function toInteractionRequest(approval: ApprovalRequest, timeoutMs?: number): InteractionRequest {
  const source = approval.source === 'codex-app-server'
    ? 'codex-app-server' as const
    : approval.source === 'mcp'
      ? 'mcp' as const
      : 'huntian' as const;
  return {
    interactionId: approval.toolCallId,
    kind: 'confirm',
    source,
    // Same fallback emitApprovalEvent has always used for trace attribution.
    backend: approval.backend
      ?? (approval.source === 'codex-app-server' ? 'external-sdk' : 'catty'),
    chatSessionId: approval.chatSessionId ?? 'global',
    toolCallId: approval.toolCallId,
    toolName: approval.toolName,
    title: approval.toolName,
    persistence: 'turn',
    ...(timeoutMs != null
      ? {
          timeoutMs,
          autoResolution: {
            value: { approved: false, scope: 'once', cancelled: false },
            status: 'timeout' as const,
          },
        }
      : {}),
    metadata: { approval },
  };
}

/** Translate a gate answer back into the legacy resolution shape. */
function resolutionFromAnswer(answer: InteractionAnswer): ApprovalResolution {
  if (answer.status === 'cancelled') return { approved: false, scope: 'once', cancelled: true };
  if (answer.status === 'timeout') return { approved: false, scope: 'once', cancelled: false };
  const value = isPlainRecord(answer.value) ? (answer.value as Partial<ApprovalResolution>) : {};
  return {
    approved: value.approved === true,
    scope: value.scope === 'session' ? 'session' : 'once',
    cancelled: value.cancelled === true,
  };
}

let adapterSubscribed = false;

/**
 * One-time bridge from gate events to the legacy approval listener/event
 * shapes. Order matters: the gate fires resolved before cleared, which
 * reproduces the legacy timeout sequence (promise → approval_resolved →
 * clearedListeners).
 */
function ensureApprovalAdapterSubscriptions(): void {
  if (adapterSubscribed) return;
  adapterSubscribed = true;

  onInteractionRequested((interaction) => {
    const approval = toApprovalRequest(interaction);
    if (!approval) return;
    approvalInteractionIds.add(interaction.interactionId);
    for (const listener of listeners) {
      try { listener(approval); } catch { /* ignore listener errors */ }
    }
  });

  onInteractionResolved((interaction, answer) => {
    // Answered approvals emit from resolveApproval's finish(); cancellation
    // historically emits nothing. Only the timeout path emits here.
    if (answer.status !== 'timeout') return;
    if (!approvalInteractionIds.has(interaction.interactionId)) return;
    const approval = toApprovalRequest(interaction);
    if (approval) emitApprovalEvent('approval_resolved', approval, { outcome: 'timeout' });
  });

  onInteractionsCleared((interactionIds) => {
    const forwarded: string[] = [];
    for (const id of interactionIds) {
      if (approvalInteractionIds.delete(id)) forwarded.push(id);
    }
    if (forwarded.length === 0) return;
    for (const cl of clearedListeners) {
      try { cl(forwarded); } catch { /* ignore listener errors */ }
    }
  });
}

/**
 * Called from a tool's `execute` function when it needs user approval.
 * Returns a Promise<boolean> that resolves to `true` (approved) or `false` (denied).
 * The UI is notified via the listener system to render approval buttons.
 *
 * Idle auto-deny uses `timeoutMs` (default 5 minutes). Review activity re-arms
 * a fresh idle window from *now*, but never past a hard deadline from creation
 * (default 3× idle, capped at 30 minutes) so late review is not cut off at the
 * original idle mark while still staying bounded. The gate owns both windows.
 */
export function requestApproval(
  toolCallId: string,
  toolName: string,
  args: Record<string, unknown>,
  chatSessionId?: string,
  timeoutMs: number = CATTY_APPROVAL_TIMEOUT_MS,
  capabilityId?: string,
  backend?: AgentBackend,
  opts?: { skipGrantCheck?: boolean },
): Promise<boolean> {
  const request: ApprovalRequest = {
    toolCallId,
    toolName,
    args,
    chatSessionId,
    capabilityId: capabilityId ?? resolveCapabilityId(toolName),
    ...(backend ? { backend } : {}),
  };

  // Self-check-driven approvals are bypass-immune: a stored "always allow"
  // grant must never satisfy them (docs/huntian/arch.md — permission engine).
  if (!opts?.skipGrantCheck && isGrantedByRules(request)) {
    return Promise.resolve(true);
  }

  ensureApprovalAdapterSubscriptions();
  // A duplicate join keeps the first registration (and must not re-trace).
  if (!hasPendingInteraction(toolCallId)) {
    emitApprovalEvent('approval_requested', request);
  }
  approvalInteractionIds.add(toolCallId);

  return requestInteraction(toInteractionRequest(request, timeoutMs))
    .then(resolutionFromAnswer)
    .then((resolution) => resolution.approved);
}

/**
 * Cancel / reset the idle auto-deny timer after the user starts reviewing or
 * interacting with the card. Local approvals re-arm idle from *now* for a
 * fresh idleMs window, never past the hard creation deadline (gate review).
 * Timeout never auto-approves.
 */
export function cancelApprovalTimeout(toolCallId: string): void {
  // Safe no-op when the entry or its timer does not exist.
  reviewInteraction(toolCallId);

  // MCP / Codex App Server approvals are timed in the main process.
  // MCP cancel drops idle but keeps the absolute creation deadline.
  if (toolCallId.startsWith('mcp_approval_')) {
    const bridge = (window as unknown as {
      huntian?: { cancelMcpApprovalTimeout?: (id: string) => Promise<unknown> };
    }).huntian;
    void bridge?.cancelMcpApprovalTimeout?.(toolCallId);
  } else if (toolCallId.startsWith('codex_interaction_')) {
    const bridge = (window as unknown as {
      huntian?: { cancelCodexAppServerInteractionTimeout?: (id: string) => Promise<unknown> };
    }).huntian;
    void bridge?.cancelCodexAppServerInteractionTimeout?.(toolCallId);
  }
}

/**
 * Called from the UI when the user approves or rejects a tool execution.
 * Handles both SDK tool calls (local Promise) and MCP tool calls (IPC to main process).
 */
export function resolveApproval(
  toolCallId: string,
  decision: boolean | ResolveApprovalOptions,
): void {
  const approved = typeof decision === 'boolean' ? decision : decision.approved;
  const persistGrant = typeof decision === 'boolean' ? undefined : decision.persistGrant;
  const persistGrants = typeof decision === 'boolean'
    ? undefined
    : (decision.persistGrants ?? (persistGrant ? [persistGrant] : undefined));
  const resolution: ApprovalResolution = {
    approved,
    scope: typeof decision === 'boolean' ? 'once' : (decision.scope ?? 'once'),
    cancelled: typeof decision === 'boolean' ? false : decision.cancelled === true,
  };

  const interaction = findPendingApprovalInteraction(toolCallId);
  if (!interaction) {
    // Stale UI click after the entry was already drained — do not fan out
    // a second MCP IPC response for a missing approval.
    return;
  }
  const request = toApprovalRequest(interaction);

  // Answered approvals never fired cleared events historically (the UI drops
  // its own card) — unregister before resolving so the cleared bridge skips
  // this id while timeout/cancel paths still forward.
  approvalInteractionIds.delete(toolCallId);
  resolveInteraction({
    interactionId: toolCallId,
    status: 'answered',
    value: resolution,
    answeredAt: Date.now(),
  });

  const finish = (accepted: boolean) => {
    let persistedGrantId: string | undefined;
    if (approved && accepted && request?.source !== 'codex-app-server' && persistGrants?.length) {
      for (const grant of persistGrants) {
        grantPersister?.(grant);
        persistedGrantId = grant.id;
      }
    }
    if (request) {
      emitApprovalEvent('approval_resolved', request, {
        outcome: approved && accepted ? 'approved' : 'denied',
        persistedGrantId,
      });
    }
  };

  // The main process owns the MCP timeout and socket lifecycle. Persist a
  // grant only after it confirms that this approval was still active.
  if (toolCallId.startsWith('mcp_approval_')) {
    const bridge = (window as unknown as {
      huntian?: {
        respondMcpApproval?: (id: string, approved: boolean, scope: 'once' | 'session') => Promise<{ ok?: boolean; accepted?: boolean }>;
      };
    }).huntian;
    if (!bridge?.respondMcpApproval) {
      finish(false);
      return;
    }
    void bridge.respondMcpApproval(toolCallId, approved, resolution.scope)
      .then((result) => finish(result?.ok === true && result?.accepted === true))
      .catch(() => finish(false));
    return;
  }
  finish(true);
}

/**
 * Subscribe to approval request events. Returns an unsubscribe function.
 */
export function onApprovalRequest(listener: ApprovalRequestListener): () => void {
  ensureApprovalAdapterSubscriptions();
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/**
 * Subscribe to approval cleared/removed events. Returns an unsubscribe function.
 * Fired when approvals are cleared (e.g. on session stop) or timed out,
 * so the UI can remove stale approval cards.
 */
export function onApprovalCleared(listener: ApprovalClearedListener): () => void {
  ensureApprovalAdapterSubscriptions();
  clearedListeners.add(listener);
  return () => { clearedListeners.delete(listener); };
}

/**
 * Replay all currently pending approval requests to a listener.
 * Useful when ChatMessageList remounts after being unmounted — without this,
 * approvals that fired while unmounted would be silently missed and the
 * corresponding execute Promises would hang indefinitely.
 *
 * This covers both SDK and MCP approvals since both live in the same gate,
 * and imports requests mirrored by other windows first.
 */
export function replayPendingApprovals(listener: ApprovalRequestListener): void {
  ensureApprovalAdapterSubscriptions();
  replayPendingInteractions(() => {});
  for (const interaction of getPendingInteractionRequests()) {
    const approval = toApprovalRequest(interaction);
    if (!approval) continue;
    approvalInteractionIds.add(interaction.interactionId);
    try { listener(approval); } catch { /* ignore */ }
  }
}

/**
 * Register an approval raised by an external backend (Codex app-server).
 * Duplicate ids are ignored unless `force` — a re-registration after a
 * failed IPC round-trip must replace the drained entry and its mirrored
 * outcome so the card comes back.
 */
export function registerExternalApproval(
  request: ApprovalRequest,
  onResolve: (resolution: ApprovalResolution) => void,
  opts?: { force?: boolean },
): void {
  ensureApprovalAdapterSubscriptions();
  if (opts?.force || !hasPendingInteraction(request.toolCallId)) {
    emitApprovalEvent('approval_requested', request);
  }
  approvalInteractionIds.add(request.toolCallId);
  registerExternalInteraction(
    toInteractionRequest(request),
    (answer) => onResolve(resolutionFromAnswer(answer)),
    opts,
  );
}

export function clearPendingApprovalIds(toolCallIds: string[]): void {
  ensureApprovalAdapterSubscriptions();
  const owned = toolCallIds.filter((id) => approvalInteractionIds.has(id));
  // The gate drop fires its cleared event; the adapter bridge above forwards
  // the approval-owned ids to clearedListeners and unregisters them.
  clearInteractionIds(owned);
}

/**
 * Check if a specific toolCallId has a pending approval.
 */
export function hasPendingApproval(toolCallId: string): boolean {
  return approvalInteractionIds.has(toolCallId) && hasPendingInteraction(toolCallId);
}

/**
 * Clear pending approvals, optionally scoped to a specific chatSessionId.
 * Resolves matching entries with `false` (denied) so execute functions don't hang.
 * Also notifies cleared-listeners so the UI can remove stale approval cards.
 *
 * When chatSessionId is provided, only approvals belonging to that session
 * are cleared — preventing cross-session interference in concurrent chats.
 * When omitted, all pending approvals are cleared (backward-compatible).
 *
 * Note (interactions.md §3.5): this now drops *every* pending interaction for
 * the scope — agent questions and elicitations share the one lifecycle, so a
 * stopped chat never leaves an orphaned card or a hung tool execute.
 */
export function clearAllPendingApprovals(chatSessionId?: string): void {
  ensureApprovalAdapterSubscriptions();
  clearAllInteractions(chatSessionId);
}

/**
 * Set up a bridge to receive MCP/SDK-agent approval requests from the Electron main process.
 * Registers them in the gate, so the same ToolCall UI handles both SDK and
 * MCP approvals, and approvals survive ChatMessageList unmount/remount cycles
 * via replayPendingApprovals().
 *
 * IMPORTANT: Call this from a component that stays mounted for the lifetime of
 * the AI panel (e.g. AIChatSidePanel), NOT from ChatMessageList which unmounts
 * on tab switches.
 *
 * Returns an unsubscribe function.
 */
export function setupMcpApprovalBridge(): () => void {
  const bridge = (window as unknown as {
    huntian?: {
      onMcpApprovalRequest?: (cb: (payload: {
        approvalId: string;
        toolName: string;
        args: Record<string, unknown>;
        chatSessionId?: string;
        target?: ApprovalRequest['target'];
        allowSession?: boolean;
      }) => void) => () => void;
      onMcpApprovalCleared?: (cb: (payload: {
        approvalIds: string[];
      }) => void) => () => void;
    };
  }).huntian;
  if (!bridge?.onMcpApprovalRequest) return () => {};
  ensureApprovalAdapterSubscriptions();

  const unsubRequest = bridge.onMcpApprovalRequest((payload) => {
    const request: ApprovalRequest = {
      toolCallId: payload.approvalId,
      toolName: payload.toolName,
      args: payload.args,
      chatSessionId: payload.chatSessionId,
      capabilityId: resolveCapabilityId(payload.toolName),
      source: 'mcp',
      target: payload.target,
      allowSession: payload.allowSession,
    };

    // Registered in the gate so it survives unmount/remount. onResolved is a
    // no-op because MCP resolution goes through IPC (handled in
    // resolveApproval when toolCallId starts with 'mcp_approval_'), and no
    // timeoutMs because the main process owns the timer.
    const isNew = !hasPendingInteraction(payload.approvalId);
    approvalInteractionIds.add(payload.approvalId);
    registerExternalInteraction(toInteractionRequest(request), () => {});

    // Fresh registrations notify listeners via the gate bridge; a duplicate
    // delivery is deduped silently there, so re-notify directly (legacy
    // behavior notified listeners unconditionally).
    if (isNew) return;
    for (const listener of listeners) {
      try { listener(request); } catch { /* ignore listener errors */ }
    }
  });

  // Subscribe to main-process approval cleared events (timeout, cancel)
  // so stale approval cards are removed from the renderer UI.
  const unsubCleared = bridge.onMcpApprovalCleared?.((payload) => {
    clearPendingApprovalIds(payload.approvalIds);
  });

  return () => {
    unsubRequest();
    unsubCleared?.();
  };
}
