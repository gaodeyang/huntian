/**
 * Fleet rollouts, published to the renderer.
 *
 * The rollout registry is the single writer of rollout state; this is the
 * `useSyncExternalStore` seam over it, so the fleet panel and the chat rollout
 * card follow the same run without either of them polling. The registry's
 * notification carries no payload, so the snapshot is rebuilt and cached here —
 * `getSnapshot` has to return a stable reference between notifications or React
 * re-renders forever.
 *
 * The control verbs live here too, next to the subscription they invalidate.
 * They are deliberately thin: the point is that a pause clicked on the card and
 * a pause the model asked for take the same path through the registry, and so
 * land in the audit trail looking exactly the same.
 */

import { useSyncExternalStore } from 'react';

import { STORAGE_KEY_DISMISSED_ROLLOUTS } from '../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';
import { DEFAULT_FLEET_MAX_RUNS } from '../../infrastructure/ai/harness/fleet/runStore';
import { topLevelGroupPath, type FleetScope } from '../../domain/fleetScope';
import {
  getFleetRolloutRegistry,
  type RolloutActionResult,
  type RolloutSnapshot,
} from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import {
  executeFleetRolloutRollback,
  type FleetRollbackView,
  type FleetToolError,
} from '../../infrastructure/ai/harness/fleet/tools';

export interface FleetRunsSnapshot {
  /** Every run the store holds, newest first, live ones flagged. */
  runs: readonly RolloutSnapshot[];
}

const EMPTY_SNAPSHOT: FleetRunsSnapshot = { runs: [] };

/** What the audit trail records when the user — not the model — stops a run. */
export const FLEET_UI_ABORT_REASON = 'The user stopped the rollout from the fleet panel.';

export const FLEET_UI_ROLLBACK_REASON =
  'The user halted the rollout so its changes can be rolled back.';

let snapshot: FleetRunsSnapshot = EMPTY_SNAPSHOT;
const listeners = new Set<() => void>();
let registryUnsubscribe: (() => void) | undefined;

export function getFleetRunsSnapshot(): FleetRunsSnapshot {
  return snapshot;
}

/** `enabled: false` keeps the registry subscription off while a panel is hidden. */
export function subscribeFleetRunsNoop(): () => void {
  return () => {};
}

function notify(): void {
  snapshot = { runs: getFleetRolloutRegistry().list() };
  for (const listener of listeners) listener();
}

export function subscribeFleetRuns(listener: () => void): () => void {
  listeners.add(listener);
  if (!registryUnsubscribe) {
    const registry = getFleetRolloutRegistry();
    registryUnsubscribe = registry.subscribe(notify);
    // A rollout that began before this component mounted is already history.
    snapshot = { runs: registry.list() };
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) {
      registryUnsubscribe?.();
      registryUnsubscribe = undefined;
    }
  };
}

export function useFleetRuns(options?: { enabled?: boolean }): FleetRunsSnapshot {
  const enabled = options?.enabled !== false;
  return useSyncExternalStore(
    enabled ? subscribeFleetRuns : subscribeFleetRunsNoop,
    getFleetRunsSnapshot,
    getFleetRunsSnapshot,
  );
}

// A receipt is presentation state, not part of the rollout audit record.
let dismissed: Map<string, string> | undefined;
function dismissedReceipts(): Map<string, string> {
  if (dismissed) return dismissed;
  dismissed = new Map();
  try {
    const rows = localStorageAdapter.read<unknown>(STORAGE_KEY_DISMISSED_ROLLOUTS);
    if (Array.isArray(rows)) for (const row of rows.slice(-DEFAULT_FLEET_MAX_RUNS)) {
      if (Array.isArray(row) && typeof row[0] === 'string' && typeof row[1] === 'string') dismissed.set(row[0], row[1]);
    }
  } catch { /* storage unavailable: keep the window-local dismissals */ }
  return dismissed;
}

export function dismissRolloutReceipt(run: RolloutSnapshot): void {
  if (run.live || !run.chatSessionId) return;
  const receipts = dismissedReceipts();
  receipts.delete(run.chatSessionId);
  receipts.set(run.chatSessionId, run.runId);
  if (receipts.size > DEFAULT_FLEET_MAX_RUNS) receipts.delete(receipts.keys().next().value!);
  try { localStorageAdapter.write(STORAGE_KEY_DISMISSED_ROLLOUTS, [...receipts]); } catch { /* window-local */ }
  notify();
}

/** The run a chat is walking now, or the last one it walked. */
export function selectRolloutForSession(
  runs: readonly RolloutSnapshot[],
  chatSessionId: string | null | undefined,
): RolloutSnapshot | undefined {
  if (!chatSessionId) return undefined;
  const latest = runs.find(run => run.chatSessionId === chatSessionId && run.live)
    ?? runs.find(run => run.chatSessionId === chatSessionId);
  return latest?.live || latest?.runId !== dismissedReceipts().get(chatSessionId) ? latest : undefined;
}

/**
 * The runs of one environment.
 *
 * A scope sees the rollouts that touched it and nothing else; the aggregate
 * scope sees every run. The filter lives here rather than in the panel so the
 * chat's rollout card and the fleet panel agree on what a scope means.
 */
export function selectRunsInScope(
  runs: readonly RolloutSnapshot[],
  scope: FleetScope,
): RolloutSnapshot[] {
  if (scope === null) return [...runs];
  const target = topLevelGroupPath(scope);
  return runs.filter(run => run.scopePaths.includes(target));
}

export function pauseFleetRollout(runId: string): RolloutActionResult {
  return getFleetRolloutRegistry().pause(runId);
}

export function resumeFleetRollout(runId: string): RolloutActionResult {
  return getFleetRolloutRegistry().resume(runId);
}

export function abortFleetRollout(runId: string, reason?: string): RolloutActionResult {
  return getFleetRolloutRegistry().abort(runId, reason ?? FLEET_UI_ABORT_REASON);
}

/**
 * Halts a run and reports the machines it already changed. Nothing is undone:
 * the inverse operations are a plan the user approves, which is why the card
 * hands the report to the agent instead of acting on it.
 */
export function haltFleetRolloutForRollback(
  runId: string,
): FleetRollbackView | FleetToolError {
  return executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback',
    args: { runId, reason: FLEET_UI_ROLLBACK_REASON },
  });
}

/** Drops the cached snapshot; tests build a fresh registry per case. */
export function _resetFleetRunsStoreForTests(): void {
  registryUnsubscribe?.();
  registryUnsubscribe = undefined;
  listeners.clear();
  snapshot = EMPTY_SNAPSHOT;
  dismissed = undefined;
}
