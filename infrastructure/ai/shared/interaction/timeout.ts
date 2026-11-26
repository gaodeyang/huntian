/**
 * Two-window timeout policy for the generic interaction gate
 * (docs/huntian/interactions.md §3.4). Preserves the approvalGate semantics
 * verbatim because they were tuned against real usage: an idle window
 * auto-resolves if nobody looks; review activity re-arms a fresh idle window
 * but never past a hard deadline (3x idle, capped at 30 minutes) measured
 * from creation.
 */

export const DEFAULT_INTERACTION_TIMEOUT_MS = 5 * 60 * 1000;

/** Absolute upper bound for any interaction hard deadline (30 minutes). */
export const INTERACTION_HARD_DEADLINE_MAX_MS = 30 * 60 * 1000;

export interface InteractionDeadlines {
  idleMs: number;
  hardDeadlineMs: number;
}

/**
 * hardDeadlineMs is always >= idleMs and capped by the 30m global max when
 * the 3x multiplier would exceed it (unless idle itself is larger).
 */
export function resolveInteractionDeadlines(
  timeoutMs: number = DEFAULT_INTERACTION_TIMEOUT_MS,
): InteractionDeadlines {
  const idleMs = Math.max(0, Number.isFinite(timeoutMs) ? timeoutMs : DEFAULT_INTERACTION_TIMEOUT_MS);
  const hardDeadlineMs = Math.max(
    idleMs,
    Math.min(idleMs * 3, INTERACTION_HARD_DEADLINE_MAX_MS),
  );
  return { idleMs, hardDeadlineMs };
}

export interface InteractionTimeoutHandle {
  /**
   * Re-arm a fresh idle window from now, never past the hard deadline.
   * Fires the timeout synchronously when the hard deadline already elapsed,
   * so a late answer cannot race a deferred deny.
   */
  review(): void;
  /** Disarm without firing (the interaction was resolved). */
  cancel(): void;
}

/**
 * Arms the initial idle window immediately. The caller must register the
 * pending entry before creating the timeout so a degenerate zero-length
 * window can still find its entry when it fires synchronously.
 */
export function createInteractionTimeout(
  createdAt: number,
  deadlines: InteractionDeadlines,
  onTimeout: () => void,
): InteractionTimeoutHandle {
  const hardDeadlineAt = createdAt + deadlines.hardDeadlineMs;
  let timerId: ReturnType<typeof setTimeout> | null = null;
  let cancelled = false;

  const clearTimer = () => {
    if (timerId) {
      clearTimeout(timerId);
      timerId = null;
    }
  };

  const arm = (ms: number) => {
    clearTimer();
    if (cancelled) return;
    if (ms <= 0) {
      onTimeout();
      return;
    }
    timerId = setTimeout(() => {
      timerId = null;
      if (!cancelled) onTimeout();
    }, ms);
  };

  arm(deadlines.idleMs);

  return {
    review() {
      if (cancelled) return;
      arm(Math.min(deadlines.idleMs, hardDeadlineAt - Date.now()));
    },
    cancel() {
      cancelled = true;
      clearTimer();
    },
  };
}
