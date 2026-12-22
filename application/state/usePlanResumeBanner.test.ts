import test from 'node:test';
import assert from 'node:assert/strict';

import { InMemoryPlanGrantStore } from '../../infrastructure/ai/harness/policy/permissionEngine';
import { SessionStateStore } from '../../infrastructure/ai/harness/sessionState';
import { globalOpsPlanStore, OpsPlanStore } from '../../infrastructure/ai/harness/policy/planStore';
import { derivePlanBannerState, endPausedPlan } from './usePlanResumeBanner';
import { INTERRUPTED_REASON } from '../../infrastructure/ai/harness/orchestration/planReconcile';
import type { OpsPlan, PlanStep } from '../../infrastructure/ai/harness/policy/planStore';
import type { PlanReconcileReport } from '../../infrastructure/ai/harness/orchestration/planReconcile';

function step(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    hosts: ['10.0.0.1'],
    status: 'approved',
    dependsOn: [],
    ...overrides,
  };
}

function plan(steps: PlanStep[], overrides: Partial<OpsPlan> = {}): OpsPlan {
  return {
    id: 'plan-1',
    chatSessionId: 'chat-1',
    goal: 'Rolling restart',
    steps,
    status: 'executing',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function report(overrides: Partial<PlanReconcileReport> = {}): PlanReconcileReport {
  return {
    chatSessionId: 'chat-1',
    planId: 'plan-1',
    goal: 'Rolling restart',
    liveOwner: false,
    interrupted: [],
    resumable: true,
    ...overrides,
  };
}

test('no plan, no ownership, no report renders nothing', () => {
  assert.equal(derivePlanBannerState({}), null);
});

test('a non-executing plan renders nothing', () => {
  const awaiting = plan([step('s1')], { status: 'awaiting_approval' });
  assert.equal(derivePlanBannerState({ plan: awaiting }), null);
});

test('a plan with a step in flight renders nothing', () => {
  const running = plan([step('s1', { status: 'running' })]);
  assert.equal(derivePlanBannerState({ plan: running }), null);
});

test('a fully finished plan renders nothing', () => {
  const done = plan([step('s1', { status: 'done' }), step('s2', { status: 'rejected' })]);
  assert.equal(derivePlanBannerState({ plan: done }), null);
});

test('an interrupted plan offers resume and lists the interrupted steps', () => {
  const interrupted = plan([
    step('s1', { status: 'done' }),
    step('s2', { status: 'failed', statusReason: `nginx crashed ${INTERRUPTED_REASON}` }),
    step('s3', { status: 'approved', dependsOn: ['s2'] }),
  ]);
  const banner = derivePlanBannerState({ plan: interrupted });
  assert.equal(banner?.kind, 'resume');
  assert.equal(banner?.recovery?.kind, 'unknown');
  assert.equal(banner?.planId, 'plan-1');
  assert.equal(banner?.goal, 'Rolling restart');
  // Only the reconcile-marked step counts as interrupted; s3 is merely unfinished.
  assert.deepEqual(banner?.interrupted, ['s2']);
});

test('a paused plan without interrupted steps still offers resume (empty interrupted list)', () => {
  const paused = plan([
    step('s1', { status: 'done' }),
    step('s2', { status: 'failed', statusReason: 'command not found' }),
  ]);
  const banner = derivePlanBannerState({ plan: paused });
  assert.equal(banner?.kind, 'resume');
  assert.deepEqual(banner?.interrupted, []);
});

test('a read-only ownership claim renders the read-only banner', () => {
  const executing = plan([step('s1', { status: 'running' })]);
  const banner = derivePlanBannerState({
    plan: executing,
    ownership: { state: 'read-only', ownerWindowId: 42 },
  });
  assert.equal(banner?.kind, 'read-only');
  assert.equal(banner?.ownerWindowId, 42);
  assert.deepEqual(banner?.interrupted, []);
});

test('a live-owner boot report wins over everything, even a resumable plan', () => {
  const resumable = plan([step('s1', { status: 'failed', statusReason: INTERRUPTED_REASON })]);
  const banner = derivePlanBannerState({
    plan: resumable,
    ownership: { state: 'read-only', ownerWindowId: 7 },
    reconcileReport: report({ liveOwner: true, ownerWindowId: 99 }),
  });
  assert.equal(banner?.kind, 'read-only');
  // The boot report's owner id, not the ownership map's.
  assert.equal(banner?.ownerWindowId, 99);
});

test('a live-owner report renders read-only even when the plan was never loaded', () => {
  const banner = derivePlanBannerState({
    reconcileReport: report({ liveOwner: true, ownerWindowId: 5 }),
  });
  assert.equal(banner?.kind, 'read-only');
  assert.equal(banner?.ownerWindowId, 5);
  assert.equal(banner?.goal, 'Rolling restart');
});

test('a non-live boot report does not by itself render a banner', () => {
  // The resumable plan drives the resume banner; the report is informational.
  const banner = derivePlanBannerState({ reconcileReport: report({ liveOwner: false }) });
  assert.equal(banner, null);
});

test('owner-side execution (this window driving) renders nothing', () => {
  const executing = plan([step('s1', { status: 'running' })]);
  const banner = derivePlanBannerState({
    plan: executing,
    ownership: { state: 'owner' },
  });
  assert.equal(banner, null);
});

const idle = { planTurnState: () => 'idle' as const, getSessionStateStore: () => new SessionStateStore() };

test('end only the paused plan, keep step evidence, release grants and stop active-plan reinjection', async () => {
  const store = new OpsPlanStore();
  const grants = new InMemoryPlanGrantStore();
  const old = plan([step('done', { status: 'done' }), step('bad', { status: 'failed', statusReason: 'exit 1' }), step('later')]);
  store.set(old);
  const grant = { planId: old.id, stepId: 'later', invocationHash: 'frozen' };
  grants.add(grant);
  grants.add({ ...grant, planId: 'plan-10' });
  assert.equal(derivePlanBannerState({ plan: old })?.failedStepId, 'bad');
  assert.equal(await endPausedPlan(old, idle, async () => assert.fail(), () => true, { store, grants }), true);
  assert.equal(store.get('chat-1')?.status, 'aborted');
  assert.deepEqual(store.get('chat-1')?.steps, old.steps);
  assert.equal(grants.has(grant), false);
  assert.equal(grants.size, 1);
  assert.equal(store.toReinjectionText('chat-1'), undefined);
  assert.equal(derivePlanBannerState({ plan: store.get('chat-1') }), null);
  assert.equal(await endPausedPlan(old, idle, async () => assert.fail(), () => true, { store, grants }), false);
});

test('do not end stale, active, rollback or foreign plans', async () => {
  const store = new OpsPlanStore();
  const old = plan([step('bad', { status: 'failed' })]);
  store.set(old);
  const finish = (target: OpsPlan) => endPausedPlan(target, idle, async () => assert.fail(), () => true, { store });
  assert.equal(await finish({ ...old, id: 'stale' }), false);
  assert.equal(await endPausedPlan(old, idle, async () => assert.fail(), () => true, { store, persistence: {
    getOwnership: () => ({ state: 'read-only' }), saveEnd: async () => assert.fail(),
  } }), false);
  assert.equal(await endPausedPlan(old, idle, async () => assert.fail(), () => true, { store, persistence: {
    getOwnership: () => ({ state: 'owner' }), saveEnd: async () => false,
  } }), false);
  assert.equal(store.get('chat-1'), old);
  store.set(plan([step('active', { status: 'running' })]));
  assert.equal(await finish(store.get('chat-1')!), false);
  store.set({ ...old, status: 'rolling_back' });
  assert.equal(await finish(store.get('chat-1')!), false);
});

test('end waits for the matching reply and refuses duplicate, stale, busy and switched sessions', async t => {
  const old = plan([step('a', { status: 'failed', recovery: { kind: 'unknown' } })]);
  const id = old.chatSessionId;
  globalOpsPlanStore.set(old);
  t.after(() => globalOpsPlanStore.clear(id));
  const session = new SessionStateStore();
  session.mergePlan(id, [{ text: 'old', completed: false }], old.id);
  session.mergePlan('other', [{ text: 'unrelated', completed: false }], 'other');
  let turn: 'idle' | 'busy' | 'replying' = 'busy';
  const runtime = { planTurnState: () => turn, getSessionStateStore: () => session };
  let selected = true;
  let stops = 0;
  const end = () => endPausedPlan(old, runtime, async target => {
    assert.equal(target, id);
    stops++;
    turn = 'idle';
  }, () => selected);
  assert.equal(await end(), false);
  assert.equal(stops, 0);
  turn = 'replying';
  const switched = end();
  selected = false;
  assert.equal(await switched, false);
  assert.equal(globalOpsPlanStore.get(id), old);
  selected = true;
  turn = 'replying';
  assert.deepEqual(await Promise.all([end(), end()]), [true, false]);
  assert.equal(stops, 2);
  assert.equal(globalOpsPlanStore.get(id)?.status, 'aborted');
  assert.deepEqual(session.get(id).planItems, []);
  assert.equal(session.get('other').planItems[0].text, 'unrelated');
  globalOpsPlanStore.set({ ...old });
  assert.equal(await end(), false);
});
