import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OpsPlanStore,
  type OpsPlan,
  type ParkedQuestion,
  type PlanStep,
} from './planStore';
import {
  createPlanPersistence,
  type PersistedPlanRecord,
  type PlanPersistenceBridge,
  type PlanOwnership,
} from './planPersistence';
import type { InteractionRequest } from '../../shared/interaction/types';

function makeStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    hosts: ['10.0.0.1'],
    status: 'pending',
    dependsOn: [],
    ...overrides,
  };
}

function makePlan(steps: PlanStep[], overrides: Partial<OpsPlan> = {}): OpsPlan {
  return {
    id: 'plan-1',
    chatSessionId: 'chat-1',
    goal: 'Restart the web tier',
    steps,
    status: 'awaiting_approval',
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

const request: InteractionRequest = {
  interactionId: 'int-1',
  kind: 'form',
  source: 'huntian',
  backend: 'policy-ops',
  chatSessionId: 'chat-1',
  title: 'Which directory?',
  persistence: 'turn',
};

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

class FakeBridge implements PlanPersistenceBridge {
  calls: string[] = [];
  plans = new Map<string, { plan: OpsPlan }>();
  deferred = new Map<string, ParkedQuestion[]>();
  listEntries: Array<{ chatSessionId: string; record: PersistedPlanRecord }> = [];
  claimMode: 'ok' | 'owned' | 'no-plan' | 'throw' = 'ok';
  claimOwnerWindowId = 99;
  heartbeatMode: 'ok' | 'not-owner' = 'ok';

  count(prefix: string): number {
    return this.calls.filter(call => call.startsWith(prefix)).length;
  }

  async setPlan(chatSessionId: string, record: { plan: OpsPlan }) {
    this.calls.push(`setPlan:${chatSessionId}`);
    this.plans.set(chatSessionId, record);
    return { ok: true, record: { ...record } };
  }

  async claimPlan(chatSessionId: string) {
    this.calls.push(`claimPlan:${chatSessionId}`);
    if (this.claimMode === 'throw') throw new Error('ipc down');
    if (this.claimMode === 'no-plan') return { ok: false };
    if (this.claimMode === 'owned') {
      return { ok: false, reason: 'owned' as const, ownerWindowId: this.claimOwnerWindowId, heartbeatAt: 1 };
    }
    return { ok: true, ownerWindowId: 7, heartbeatAt: 1 };
  }

  async heartbeatPlan(chatSessionId: string) {
    this.calls.push(`heartbeatPlan:${chatSessionId}`);
    if (this.heartbeatMode === 'not-owner') {
      return { ok: false, reason: 'not-owner' as const, ownerWindowId: this.claimOwnerWindowId };
    }
    return { ok: true, heartbeatAt: 2 };
  }

  async releasePlan(chatSessionId: string) {
    this.calls.push(`releasePlan:${chatSessionId}`);
    return { ok: true };
  }

  async listPlans() {
    this.calls.push('listPlans');
    return { ok: true, entries: this.listEntries };
  }

  async setDeferred(chatSessionId: string, questions: ParkedQuestion[]) {
    this.calls.push(`setDeferred:${chatSessionId}`);
    this.deferred.set(chatSessionId, questions);
    return { ok: true };
  }

  async getDeferred(chatSessionId: string) {
    this.calls.push(`getDeferred:${chatSessionId}`);
    return { ok: true, questions: this.deferred.get(chatSessionId) ?? null };
  }
}

test('plan mutations write through to the session store', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge });
  try {
    store.set(makePlan([makeStep('s1')], { status: 'draft' }));
    await persistence.flush('chat-1');
    assert.equal(bridge.count('setPlan:'), 1);
    assert.equal(bridge.plans.get('chat-1')?.plan.status, 'draft');

    // Rapid mutations coalesce; the persisted payload is always the latest.
    store.setPlanStatus('plan-1', 'awaiting_approval');
    store.setPlanStatus('plan-1', 'approved');
    await persistence.flush('chat-1');
    assert.equal(bridge.plans.get('chat-1')?.plan.status, 'approved');
    assert.ok(bridge.count('setPlan:') <= 3);
  } finally {
    await persistence.dispose();
  }
});

test('entering executing claims ownership and heartbeats; leaving releases', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge, heartbeatIntervalMs: 5 });
  try {
    store.set(makePlan([makeStep('s1', { status: 'approved' })], { status: 'approved' }));
    await persistence.flush('chat-1');

    store.setPlanStatus('plan-1', 'executing');
    await wait(10);
    assert.equal(bridge.count('claimPlan:'), 1);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'owner' });

    await wait(20);
    const beats = bridge.count('heartbeatPlan:');
    assert.ok(beats >= 1, `expected at least one heartbeat, got ${beats}`);

    store.setPlanStatus('plan-1', 'completed');
    await wait(10);
    assert.equal(bridge.count('releasePlan:'), 1);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'none' });
    assert.equal(bridge.plans.get('chat-1')?.plan.status, 'completed');

    const beatsAfterRelease = bridge.count('heartbeatPlan:');
    await wait(30);
    assert.equal(bridge.count('heartbeatPlan:'), beatsAfterRelease);
  } finally {
    await persistence.dispose();
  }
});

test('an owned claim renders read-only and a stale claim is taken over', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  bridge.claimMode = 'owned';
  const persistence = createPlanPersistence({ store, bridge, heartbeatIntervalMs: 5 });
  const seen: Array<{ chatSessionId: string; ownership: PlanOwnership }> = [];
  persistence.subscribeOwnership((chatSessionId, ownership) => { seen.push({ chatSessionId, ownership }); });
  try {
    store.set(makePlan([makeStep('s1', { status: 'approved' })], { status: 'approved' }));
    store.setPlanStatus('plan-1', 'executing');
    await wait(10);

    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'read-only', ownerWindowId: 99 });
    assert.equal(bridge.count('heartbeatPlan:'), 0);

    // The owning window dies: claims start succeeding and the retry loop takes
    // over the stale claim (spec.md §3.1).
    bridge.claimMode = 'ok';
    await wait(30);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'owner' });
    await wait(15);
    assert.ok(bridge.count('heartbeatPlan:') >= 1);

    assert.deepEqual(seen.map(entry => entry.ownership.state), ['read-only', 'owner']);
  } finally {
    await persistence.dispose();
  }
});

test('a lost heartbeat demotes this window to read-only', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge, heartbeatIntervalMs: 5 });
  try {
    store.set(makePlan([makeStep('s1', { status: 'approved' })], { status: 'approved' }));
    store.setPlanStatus('plan-1', 'executing');
    await wait(10);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'owner' });

    // Another window took the stale claim while this one was stalled.
    bridge.claimMode = 'owned';
    bridge.heartbeatMode = 'not-owner';
    await wait(20);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'read-only', ownerWindowId: 99 });
  } finally {
    await persistence.dispose();
  }
});

test("a 'no-plan' claim retries with a bounded number of attempts", async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  bridge.claimMode = 'no-plan';
  const persistence = createPlanPersistence({ store, bridge, heartbeatIntervalMs: 5, noPlanRetryMs: 5 });
  try {
    store.set(makePlan([makeStep('s1', { status: 'approved' })], { status: 'approved' }));
    store.setPlanStatus('plan-1', 'executing');
    await wait(120);
    assert.equal(bridge.count('claimPlan:'), 5);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'none' });
  } finally {
    await persistence.dispose();
  }
});

test('parked questions mirror into deferred.json', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge });
  try {
    store.parkQuestion({ interactionId: 'int-1', chatSessionId: 'chat-1', request, parkedAt: 100, reissueCount: 0 });
    await wait(5);
    assert.deepEqual(bridge.deferred.get('chat-1')?.map(q => q.interactionId), ['int-1']);

    store.unparkQuestion('int-1');
    await wait(5);
    assert.deepEqual(bridge.deferred.get('chat-1'), []);
  } finally {
    await persistence.dispose();
  }
});

test('hydrate loads plans and parked questions without echoing writes or claims', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const executing = makePlan([makeStep('s1', { status: 'running' })], { status: 'executing' });
  bridge.listEntries = [{ chatSessionId: 'chat-1', record: { plan: executing } }];
  bridge.deferred.set('chat-1', [{ interactionId: 'int-9', chatSessionId: 'chat-1', request, parkedAt: 1, reissueCount: 2 }]);
  const persistence = createPlanPersistence({ store, bridge, heartbeatIntervalMs: 5 });
  try {
    const ids = await persistence.hydrate();
    assert.deepEqual(ids, ['chat-1']);
    assert.equal(store.get('chat-1')?.status, 'executing');
    assert.equal(store.getParkedQuestions('chat-1')[0]?.interactionId, 'int-9');

    await wait(20);
    assert.equal(bridge.count('setPlan:'), 0);
    assert.equal(bridge.count('claimPlan:'), 0);
    assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'none' });

    // After hydration, mutations persist again; the seeded 'executing' status
    // means leaving it releases nothing (this window never owned it).
    store.setPlanStatus('plan-1', 'aborted');
    await persistence.flush('chat-1');
    assert.equal(bridge.count('setPlan:'), 1);
    assert.equal(bridge.plans.get('chat-1')?.plan.status, 'aborted');
    assert.equal(bridge.count('releasePlan:'), 0);
  } finally {
    await persistence.dispose();
  }
});

test('hydrate tolerates a failing bridge', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  bridge.listPlans = async () => { throw new Error('ipc down'); };
  const persistence = createPlanPersistence({ store, bridge });
  try {
    assert.deepEqual(await persistence.hydrate(), []);
  } finally {
    await persistence.dispose();
  }
});

test('forgetSession stops tracking before the store is cleared', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge });
  try {
    store.set(makePlan([makeStep('s1')]));
    store.parkQuestion({ interactionId: 'int-1', chatSessionId: 'chat-1', request, parkedAt: 100, reissueCount: 0 });
    await persistence.flush('chat-1');
    await wait(5);
    assert.equal(bridge.count('setPlan:'), 1);
    assert.equal(bridge.count('setDeferred:'), 1);

    // Chat deletion: forget FIRST, then clear — the parked notification from
    // clear() must not re-create deferred.json on its way out.
    persistence.forgetSession('chat-1');
    store.clear('chat-1');
    store.set(makePlan([makeStep('s1')]));
    await wait(10);
    assert.equal(bridge.count('setPlan:'), 1);
    assert.equal(bridge.count('setDeferred:'), 1);
  } finally {
    await persistence.dispose();
  }
});

test('dispose stops timers and flushes the pending plan write', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge, heartbeatIntervalMs: 5 });
  store.set(makePlan([makeStep('s1', { status: 'approved' })], { status: 'approved' }));
  store.setPlanStatus('plan-1', 'executing');
  await wait(15);
  assert.deepEqual(persistence.getOwnership('chat-1'), { state: 'owner' });

  store.setPlanStatus('plan-1', 'completed');
  await persistence.dispose();
  assert.equal(bridge.plans.get('chat-1')?.plan.status, 'completed');

  const beats = bridge.count('heartbeatPlan:');
  await wait(30);
  assert.equal(bridge.count('heartbeatPlan:'), beats);
});

test('a failed end write stays paused; a committed end survives hydration and precedes release', async () => {
  const store = new OpsPlanStore();
  const bridge = new FakeBridge();
  const persistence = createPlanPersistence({ store, bridge });
  const paused = makePlan([makeStep('s1', { status: 'failed' })], { status: 'executing' });
  const ended: OpsPlan = { ...paused, status: 'aborted' };
  try {
    store.set(paused);
    await persistence.flush('chat-1');
    const write = bridge.setPlan.bind(bridge);
    bridge.setPlan = async () => { throw new Error('disk full'); };
    assert.equal(await persistence.saveEnd(paused, ended), false);
    assert.equal(store.get('chat-1'), paused);
    assert.equal(bridge.count('releasePlan:'), 0);
    bridge.setPlan = write;
    assert.equal(await persistence.saveEnd(paused, ended), true);
    store.set(ended);
    assert.deepEqual(bridge.calls.slice(-2), ['setPlan:chat-1', 'releasePlan:chat-1']);
    bridge.listEntries = [{ chatSessionId: 'chat-1', record: bridge.plans.get('chat-1')! }];
    const reopened = new OpsPlanStore();
    const fresh = createPlanPersistence({ store: reopened, bridge });
    try {
      await fresh.hydrate();
      assert.equal(reopened.get('chat-1')?.status, 'aborted');
      assert.equal(reopened.toReinjectionText('chat-1'), undefined);
    } finally { await fresh.dispose(); }
  } finally { await persistence.dispose(); }
});
