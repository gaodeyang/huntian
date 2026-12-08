/**
 * The machines an architecture run is configuring, and the window each of them
 * was opened in.
 *
 * An architecture plan says what every machine is expected to have. The plan
 * is approved in the fleet panel, and the work of meeting it happens in
 * windows the operator can watch: a terminal, with 浑天 working inside it. This
 * store is the meeting point between the two — the panel writes what was
 * approved, the executor writes what is happening, and the terminal reads what
 * belongs to its own machine.
 *
 * The registry is keyed by the machine, not by the window: a machine is
 * configured once, and the window it was configured in is a detail of that
 * work. A window that is opened for a machine of the current run therefore
 * shows the run's state for that machine without the executor having to say
 * anything about it.
 *
 * Nothing here is persisted. A run is a run: it is over when the plan is done,
 * and the next run starts from a clean slate.
 */

import { useSyncExternalStore } from 'react';

/** Where the work on one machine stands. */
export type ArchitectureWindowStatus =
  /** The plan was approved and the machine is waiting for its window. */
  | 'approved'
  /** The window is being opened. */
  | 'preparing'
  /** 浑天 is working in the window. */
  | 'running'
  /** The machine met the expectation. */
  | 'succeeded'
  /** The machine did not, and the reason is in `lastMessage`. */
  | 'failed';

/** What is known about one machine of an architecture run. */
export interface ArchitectureWindowTask {
  /** The plan the machine belongs to. */
  planId: string;
  /** The plan's step for this machine. */
  stepId: string;
  hostId: string;
  hostLabel: string;
  /** The business the machine serves. */
  unitName: string;
  /** What the machine does for that business. */
  role: string;
  /** What the machine is expected to have, one line per requirement. */
  requirements: string[];
  status: ArchitectureWindowStatus;
  /** The window the machine was opened in, once one exists. */
  sessionId: string | null;
  /** 浑天's last sentence about the machine. */
  lastMessage: string | null;
  updatedAt: number;
}

let tasks = new Map<string, ArchitectureWindowTask>();
/**
 * The published snapshot.
 *
 * `useSyncExternalStore` compares snapshots by identity, so the list has to be
 * the same array between two notifications — a fresh one on every read would
 * re-render the panel for ever.
 */
let snapshot: ArchitectureWindowTask[] = [];
const listeners = new Set<() => void>();

function publish(next: Map<string, ArchitectureWindowTask>): void {
  tasks = next;
  snapshot = [...tasks.values()];
  for (const listener of listeners) listener();
}

/** Every machine of the current run, in the order they were registered. */
export function getArchitectureWindows(): ArchitectureWindowTask[] {
  return snapshot;
}

export function subscribeArchitectureWindows(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useArchitectureWindows(): ArchitectureWindowTask[] {
  return useSyncExternalStore(
    subscribeArchitectureWindows,
    getArchitectureWindows,
    getArchitectureWindows,
  );
}

/**
 * The run's task for the window in front of the operator, or null.
 *
 * A window is where the work happens, so the bar belongs to the window the
 * work was done in and not to every tab the machine happens to be open in.
 * The one exception is the moment before the window is bound: the executor
 * binds a session once the machine has answered, and until then the machine
 * is being set up somewhere — so any tab of that machine may say so.
 */
export function useArchitectureWindowForWindow(
  sessionId: string | undefined,
  hostId: string | undefined,
): ArchitectureWindowTask | null {
  const getSnapshot = () => {
    if (!hostId) return null;
    for (const task of tasks.values()) {
      if (task.hostId !== hostId) continue;
      if (task.sessionId === null || task.sessionId === sessionId) return task;
    }
    return null;
  };
  return useSyncExternalStore(
    subscribeArchitectureWindows,
    getSnapshot,
    getSnapshot,
  );
}

/** What the panel knows about a machine when the plan is approved. */
export interface ArchitectureWindowSeed {
  stepId: string;
  hostId: string;
  hostLabel: string;
  unitName: string;
  role: string;
  requirements: string[];
}

/**
 * Records the machines of an approved plan.
 *
 * The machines of a plan replace the machines of the previous plan: a run is
 * the current plan, and a stale machine from an earlier run would keep a
 * window busy for work nobody asked for.
 */
export function registerArchitectureWindows(
  planId: string,
  seeds: readonly ArchitectureWindowSeed[],
  now: number = Date.now(),
): void {
  const next = new Map<string, ArchitectureWindowTask>();
  for (const seed of seeds) {
    next.set(seed.hostId, {
      planId,
      stepId: seed.stepId,
      hostId: seed.hostId,
      hostLabel: seed.hostLabel,
      unitName: seed.unitName,
      role: seed.role,
      requirements: [...seed.requirements],
      status: 'approved',
      sessionId: null,
      lastMessage: null,
      updatedAt: now,
    });
  }
  publish(next);
}

/**
 * Binds a machine to the window it was opened in.
 *
 * The binding is one-way in practice — a window opens for a machine and stays
 * open — but it is also the way the window finds the machine again when the
 * run moves on.
 */
export function bindArchitectureWindowSession(hostId: string, sessionId: string): void {
  const current = tasks.get(hostId);
  if (!current || current.sessionId === sessionId) return;
  publish(new Map(tasks).set(hostId, { ...current, sessionId, updatedAt: Date.now() }));
}

/**
 * Moves a machine's work on.
 *
 * The message is 浑天's own sentence, so it is kept verbatim: the operator
 * reads what the agent said, not a summary of it.
 */
export function setArchitectureWindowStatus(
  hostId: string,
  status: ArchitectureWindowStatus,
  lastMessage?: string,
): void {
  const current = tasks.get(hostId);
  if (!current) return;
  const next: ArchitectureWindowTask = {
    ...current,
    status,
    ...(lastMessage !== undefined ? { lastMessage } : {}),
    updatedAt: Date.now(),
  };
  publish(new Map(tasks).set(hostId, next));
}

/** Forgets the machines of a plan, or every machine when no plan is named. */
export function clearArchitectureWindows(planId?: string): void {
  if (!planId) {
    if (tasks.size === 0) return;
    publish(new Map());
    return;
  }
  const next = new Map(tasks);
  let changed = false;
  for (const [hostId, task] of next) {
    if (task.planId !== planId) continue;
    next.delete(hostId);
    changed = true;
  }
  if (changed) publish(next);
}

/** Test helper: drops the registry and its subscribers. */
export function _resetArchitectureWindowsForTests(): void {
  tasks = new Map();
  snapshot = [];
  listeners.clear();
}
