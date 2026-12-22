/**
 * Plan + parked-question persistence (spec.md §3/§3.1, huntianAgent.md
 * §sessions). The renderer never touches the filesystem: every mutation of
 * the in-memory OpsPlanStore is mirrored into
 * `<userData>/HuntianAgent/sessions/<chatSessionId>/{plan,deferred}.json`
 * through the main-process session store, which serializes writes per
 * directory so concurrent windows cannot clobber each other.
 *
 * Ownership (spec.md §3.1): when a plan enters `executing` this window claims
 * it (main keys the claim on the sender webContents id — unspoofable) and
 * heartbeats every 5 s against the 15 s staleness window. A window that loses
 * or never gets the claim renders the plan read-only and keeps retrying, so a
 * stale claim (crashed or stalled owner) is taken over automatically — but
 * nothing ever auto-runs: takeover only re-establishes who may drive the
 * plan, execution itself is driven by the wave scheduler.
 *
 * Hydration is suppression-safe: plans and parked questions loaded at startup
 * never echo back into writes or claims (an interrupted `executing` plan from
 * a previous run is planReconcile's business, not this module's).
 */

import { huntianBridge } from '../../../services/huntianBridge';
import {
  globalOpsPlanStore,
  type OpsPlan,
  type OpsPlanStore,
  type ParkedQuestion,
  type PlanStatus,
} from './planStore';

/** The persisted `plan.json` record (mirrors HuntianAgentPlanRecord). */
export interface PersistedPlanRecord {
  plan: OpsPlan;
  ownerWindowId?: number;
  heartbeatAt?: number;
  reconciledAt?: number;
}

export interface PlanPersistenceBridge {
  setPlan(chatSessionId: string, record: { plan: OpsPlan; reconciledAt?: number; expectedPlan?: OpsPlan }): Promise<{ ok: boolean; record?: PersistedPlanRecord; error?: string }>;
  claimPlan(chatSessionId: string): Promise<{ ok: boolean; reason?: 'no-plan' | 'owned'; ownerWindowId?: number; heartbeatAt?: number; callerWindowId?: number; error?: string }>;
  heartbeatPlan(chatSessionId: string): Promise<{ ok: boolean; reason?: 'not-owner'; ownerWindowId?: number; heartbeatAt?: number; error?: string }>;
  releasePlan(chatSessionId: string): Promise<{ ok: boolean; reason?: 'not-owner'; error?: string }>;
  listPlans(): Promise<{ ok: boolean; entries?: Array<{ chatSessionId: string; record: PersistedPlanRecord }>; error?: string }>;
  setDeferred(chatSessionId: string, questions: ParkedQuestion[]): Promise<{ ok: boolean; error?: string }>;
  getDeferred(chatSessionId: string): Promise<{ ok: boolean; questions?: ParkedQuestion[] | null; error?: string }>;
}

export type PlanOwnershipState = 'owner' | 'read-only' | 'none';

export interface PlanOwnership {
  state: PlanOwnershipState;
  /** The OTHER window's id when state is 'read-only'. */
  ownerWindowId?: number;
}

export type PlanOwnershipListener = (chatSessionId: string, ownership: PlanOwnership) => void;

/** 5 s beats against the main-side 15 s staleness window — 3 missed beats. */
export const HEARTBEAT_INTERVAL_MS = 5000;
const NO_PLAN_RETRY_MS = 400;
const NO_PLAN_MAX_ATTEMPTS = 5;

export interface PlanPersistenceOptions {
  store?: OpsPlanStore;
  bridge: PlanPersistenceBridge;
  heartbeatIntervalMs?: number;
  /** Override of NO_PLAN_RETRY_MS (tests). */
  noPlanRetryMs?: number;
}

export interface PlanPersistence {
  hydrate(): Promise<string[]>;
  /** Ownership view for UI read-only rendering; 'none' = this window is not involved. */
  getOwnership(chatSessionId: string): PlanOwnership;
  subscribeOwnership(listener: PlanOwnershipListener): () => void;
  /** Stops all tracking for a session (chat deleted). Must run BEFORE store.clear. */
  forgetSession(chatSessionId: string): void;
  /** Resolves once pending write-throughs for the session have been issued. */
  flush(chatSessionId: string): Promise<void>;
  saveRevision(expected: OpsPlan, revised: OpsPlan): Promise<boolean>;
  saveEnd(expected: OpsPlan, ended: OpsPlan): Promise<boolean>;
  dispose(): Promise<void>;
}

interface SessionTimers {
  heartbeat?: ReturnType<typeof setInterval>;
  retryTimeout?: ReturnType<typeof setTimeout>;
  retryInterval?: ReturnType<typeof setInterval>;
}

export function createPlanPersistence(options: PlanPersistenceOptions): PlanPersistence {
  const store = options.store ?? globalOpsPlanStore;
  const bridge = options.bridge;
  const heartbeatIntervalMs = options.heartbeatIntervalMs ?? HEARTBEAT_INTERVAL_MS;
  const noPlanRetryMs = options.noPlanRetryMs ?? NO_PLAN_RETRY_MS;

  const precommitted = new WeakSet<OpsPlan>();
  const dirtyPlans = new Set<string>();
  const planWrites = new Map<string, Promise<void>>();
  const lastStatus = new Map<string, PlanStatus>();
  const ownership = new Map<string, PlanOwnership>();
  const ownershipListeners = new Set<PlanOwnershipListener>();
  const timers = new Map<string, SessionTimers>();
  const forgotten = new Set<string>();
  const noPlanAttempts = new Map<string, number>();
  let hydrating = false;
  let disposed = false;

  // --- write-through (coalesced per session) -----------------------------------

  function schedulePlanWrite(chatSessionId: string): void {
    if (hydrating || disposed || forgotten.has(chatSessionId)) return;
    dirtyPlans.add(chatSessionId);
    pumpPlanWrite(chatSessionId);
  }

  function pumpPlanWrite(chatSessionId: string): void {
    if (planWrites.has(chatSessionId) || !dirtyPlans.has(chatSessionId)) return;
    dirtyPlans.delete(chatSessionId);
    const plan = store.get(chatSessionId);
    if (!plan) return;
    const write = bridge.setPlan(chatSessionId, { plan })
      .catch(() => { /* the main store is best-effort from here; retry on next mutation */ })
      .then(() => {
        planWrites.delete(chatSessionId);
        if (dirtyPlans.has(chatSessionId)) pumpPlanWrite(chatSessionId);
      });
    planWrites.set(chatSessionId, write);
  }

  function persistDeferred(chatSessionId: string): void {
    if (hydrating || disposed || forgotten.has(chatSessionId)) return;
    const questions = store.getParkedQuestions(chatSessionId);
    void bridge.setDeferred(chatSessionId, questions).catch(() => {});
  }

  // --- ownership ----------------------------------------------------------------

  function setOwnership(chatSessionId: string, next: PlanOwnership): void {
    const previous = ownership.get(chatSessionId);
    if (previous?.state === next.state && previous?.ownerWindowId === next.ownerWindowId) return;
    ownership.set(chatSessionId, next);
    for (const listener of ownershipListeners) listener(chatSessionId, next);
  }

  function clearTimers(chatSessionId: string): void {
    const entry = timers.get(chatSessionId);
    if (!entry) return;
    if (entry.heartbeat !== undefined) clearInterval(entry.heartbeat);
    if (entry.retryTimeout !== undefined) clearTimeout(entry.retryTimeout);
    if (entry.retryInterval !== undefined) clearInterval(entry.retryInterval);
    timers.delete(chatSessionId);
  }

  function scheduleRetry(chatSessionId: string, ms: number, run: () => void): void {
    const existing = timers.get(chatSessionId) ?? {};
    if (existing.retryTimeout !== undefined) clearTimeout(existing.retryTimeout);
    const retryTimeout = setTimeout(() => {
      const entry = timers.get(chatSessionId);
      if (entry) {
        entry.retryTimeout = undefined;
        if (entry.heartbeat === undefined && entry.retryInterval === undefined) timers.delete(chatSessionId);
      }
      run();
    }, ms);
    timers.set(chatSessionId, { ...existing, retryTimeout });
  }

  function startHeartbeat(chatSessionId: string): void {
    clearTimers(chatSessionId);
    const heartbeat = setInterval(() => { void heartbeatTick(chatSessionId); }, heartbeatIntervalMs);
    timers.set(chatSessionId, { heartbeat });
  }

  async function heartbeatTick(chatSessionId: string): Promise<void> {
    let result;
    try {
      result = await bridge.heartbeatPlan(chatSessionId);
    } catch {
      return; // transient — the next beat retries; staleness is the backstop
    }
    if (disposed || result.ok) return;
    // Lost the claim (a stalled beat let another window take over).
    clearTimers(chatSessionId);
    setOwnership(chatSessionId, {
      state: 'read-only',
      ...(result.ownerWindowId !== undefined ? { ownerWindowId: result.ownerWindowId } : {}),
    });
    if (lastStatus.get(chatSessionId) === 'executing') startClaimRetry(chatSessionId);
  }

  function startClaimRetry(chatSessionId: string): void {
    const existing = timers.get(chatSessionId);
    if (existing?.retryInterval !== undefined) return;
    const retryInterval = setInterval(() => { void retryClaim(chatSessionId); }, heartbeatIntervalMs);
    timers.set(chatSessionId, { ...existing, retryInterval });
  }

  async function retryClaim(chatSessionId: string): Promise<void> {
    if (disposed || forgotten.has(chatSessionId) || lastStatus.get(chatSessionId) !== 'executing') {
      clearTimers(chatSessionId);
      return;
    }
    let result;
    try {
      result = await bridge.claimPlan(chatSessionId);
    } catch {
      return;
    }
    if (disposed) return;
    if (result.ok) {
      clearTimers(chatSessionId);
      setOwnership(chatSessionId, { state: 'owner' });
      startHeartbeat(chatSessionId);
    } else if (result.reason === 'owned') {
      setOwnership(chatSessionId, {
        state: 'read-only',
        ...(result.ownerWindowId !== undefined ? { ownerWindowId: result.ownerWindowId } : {}),
      });
    }
  }

  async function acquireOwnership(chatSessionId: string): Promise<void> {
    clearTimers(chatSessionId);
    let result: Awaited<ReturnType<PlanPersistenceBridge['claimPlan']>>;
    try {
      result = await bridge.claimPlan(chatSessionId);
    } catch {
      result = { ok: false };
    }
    if (disposed || forgotten.has(chatSessionId) || lastStatus.get(chatSessionId) !== 'executing') return;
    if (result.ok) {
      noPlanAttempts.delete(chatSessionId);
      setOwnership(chatSessionId, { state: 'owner' });
      startHeartbeat(chatSessionId);
      return;
    }
    if (result.reason === 'owned') {
      noPlanAttempts.delete(chatSessionId);
      setOwnership(chatSessionId, {
        state: 'read-only',
        ...(result.ownerWindowId !== undefined ? { ownerWindowId: result.ownerWindowId } : {}),
      });
      // Spec.md §3.1: a second window may take over a stale claim.
      startClaimRetry(chatSessionId);
      return;
    }
    // 'no-plan' or transport failure — the setPlan write may not have landed
    // yet; bounded retries, then give up (the plan simply stays unowned).
    const attempts = (noPlanAttempts.get(chatSessionId) ?? 0) + 1;
    noPlanAttempts.set(chatSessionId, attempts);
    if (attempts >= NO_PLAN_MAX_ATTEMPTS) {
      noPlanAttempts.delete(chatSessionId);
      return;
    }
    scheduleRetry(chatSessionId, noPlanRetryMs, () => { void acquireOwnership(chatSessionId); });
  }

  async function relinquishOwnership(chatSessionId: string): Promise<void> {
    clearTimers(chatSessionId);
    noPlanAttempts.delete(chatSessionId);
    const wasOwner = ownership.get(chatSessionId)?.state === 'owner';
    setOwnership(chatSessionId, { state: 'none' });
    if (!wasOwner) return;
    try {
      await bridge.releasePlan(chatSessionId);
    } catch {
      // Best effort — a stale claim expires on its own within 15 s.
    }
  }

  // --- store subscription --------------------------------------------------------

  const unsubscribePlan = store.subscribe((plan) => {
    if (disposed) return;
    const chatSessionId = plan.chatSessionId;
    const previous = lastStatus.get(chatSessionId);
    lastStatus.set(chatSessionId, plan.status);
    if (hydrating || forgotten.has(chatSessionId)) return;
    if (!precommitted.has(plan)) schedulePlanWrite(chatSessionId);
    if (plan.status === 'executing' && previous !== 'executing') {
      void acquireOwnership(chatSessionId);
    } else if (plan.status !== 'executing' && previous === 'executing') {
      void relinquishOwnership(chatSessionId);
    }
  });

  const unsubscribeParked = store.subscribeParked((chatSessionId) => {
    persistDeferred(chatSessionId);
  });

  // --- public surface ---------------------------------------------------------------

  async function hydrate(): Promise<string[]> {
    let listed;
    try {
      listed = await bridge.listPlans();
    } catch {
      return [];
    }
    if (!listed.ok || !listed.entries) return [];
    hydrating = true;
    try {
      for (const entry of listed.entries) {
        store.set(entry.record.plan);
        lastStatus.set(entry.chatSessionId, entry.record.plan.status);
      }
      for (const entry of listed.entries) {
        let deferred;
        try {
          deferred = await bridge.getDeferred(entry.chatSessionId);
        } catch {
          continue;
        }
        for (const question of deferred.questions ?? []) store.parkQuestion(question);
      }
    } finally {
      hydrating = false;
    }
    return listed.entries.map(entry => entry.chatSessionId);
  }

  function forgetSession(chatSessionId: string): void {
    forgotten.add(chatSessionId);
    clearTimers(chatSessionId);
    dirtyPlans.delete(chatSessionId);
    noPlanAttempts.delete(chatSessionId);
    ownership.delete(chatSessionId);
    lastStatus.delete(chatSessionId);
  }

  async function flush(chatSessionId: string): Promise<void> {
    while (planWrites.has(chatSessionId)) {
      await planWrites.get(chatSessionId);
    }
  }

  async function dispose(): Promise<void> {
    disposed = true;
    unsubscribePlan();
    unsubscribeParked();
    for (const chatSessionId of [...timers.keys()]) clearTimers(chatSessionId);
    // Loop: a finishing write re-pumps its session when it was re-dirtied
    // mid-flight, and the re-pump must also be awaited before disposing.
    while (dirtyPlans.size > 0 || planWrites.size > 0) {
      for (const chatSessionId of [...dirtyPlans]) pumpPlanWrite(chatSessionId);
      await Promise.all([...planWrites.values()]);
    }
    planWrites.clear();
    dirtyPlans.clear();
  }

  // Compare against the exact persisted failure under the main-process session lock.
  async function saveTransition(expected: OpsPlan, next: OpsPlan): Promise<boolean> {
    const id = expected.chatSessionId;
    await flush(id);
    if (disposed || hydrating || forgotten.has(id) || store.get(id) !== expected
      || ownership.get(id)?.state === 'read-only') return false;
    const saved = await bridge.setPlan(id, { plan: next, expectedPlan: expected }).catch(() => null);
    if (!saved?.ok || store.get(id) !== expected) return false;
    precommitted.add(next);
    return true;
  }

  return {
    hydrate,
    getOwnership: (chatSessionId) => ownership.get(chatSessionId) ?? { state: 'none' },
    subscribeOwnership(listener) {
      ownershipListeners.add(listener);
      return () => { ownershipListeners.delete(listener); };
    },
    forgetSession,
    flush,
    saveEnd: saveTransition,
    async saveRevision(expected, revised) {
      if (!await saveTransition(expected, revised)) return false;
      setOwnership(expected.chatSessionId, { state: 'owner' });
      startHeartbeat(expected.chatSessionId);
      return true;
    },
    dispose,
  };
}

/** Adapts the preload surface; undefined when the bridge methods are absent. */
export function createHuntianPlanPersistenceBridge(): PlanPersistenceBridge | undefined {
  const bridge = huntianBridge.get();
  if (!bridge) return undefined;
  const {
    huntianSessionSetPlan,
    huntianSessionClaimPlan,
    huntianSessionPlanHeartbeat,
    huntianSessionReleasePlan,
    huntianSessionListPlans,
    huntianSessionSetDeferred,
    huntianSessionGetDeferred,
  } = bridge;
  if (!huntianSessionSetPlan || !huntianSessionClaimPlan || !huntianSessionPlanHeartbeat
    || !huntianSessionReleasePlan || !huntianSessionListPlans || !huntianSessionSetDeferred
    || !huntianSessionGetDeferred) {
    return undefined;
  }
  return {
    setPlan: (chatSessionId, record) => huntianSessionSetPlan(chatSessionId, record),
    claimPlan: (chatSessionId) => huntianSessionClaimPlan(chatSessionId),
    heartbeatPlan: (chatSessionId) => huntianSessionPlanHeartbeat(chatSessionId),
    releasePlan: (chatSessionId) => huntianSessionReleasePlan(chatSessionId),
    listPlans: () => huntianSessionListPlans(),
    setDeferred: (chatSessionId, questions) => huntianSessionSetDeferred(chatSessionId, questions),
    getDeferred: (chatSessionId) => huntianSessionGetDeferred(chatSessionId),
  };
}

// --- app-wide singleton ----------------------------------------------------------

let globalPlanPersistence: PlanPersistence | undefined;
let globalInitPromise: Promise<PlanPersistence | undefined> | undefined;

/** Idempotent: attaches the subscriber and hydrates from disk on first call. */
export function initGlobalPlanPersistence(): Promise<PlanPersistence | undefined> {
  if (!globalInitPromise) {
    globalInitPromise = (async () => {
      const bridge = createHuntianPlanPersistenceBridge();
      if (!bridge) return undefined;
      const persistence = createPlanPersistence({ bridge });
      globalPlanPersistence = persistence;
      await persistence.hydrate();
      return persistence;
    })();
  }
  return globalInitPromise;
}

export function getGlobalPlanPersistence(): PlanPersistence | undefined {
  return globalPlanPersistence;
}

export function _resetGlobalPlanPersistenceForTests(): void {
  globalPlanPersistence = undefined;
  globalInitPromise = undefined;
}
