import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INTERRUPTED_REASON,
  reconcilePlans,
  type PlanReconcileReport,
} from './planReconcile';
import { OpsPlanStore, type OpsPlan, type PlanStep } from '../policy/planStore';
import type { PersistedPlanRecord, PlanPersistenceBridge } from '../policy/planPersistence';
import type { AuditInput } from '../policy/auditLog';

function makeStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    hosts: ['10.0.0.1'],
    status: 'approved',
    dependsOn: [],
    invocation: { capabilityId: 'terminal.execute', args: { command: `echo ${id}` } },
    ...overrides,
  };
}

function planOf(steps: PlanStep[], overrides: Partial<OpsPlan> = {}): OpsPlan {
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

interface FakeBridge {
  bridge: Pick<PlanPersistenceBridge, 'listPlans' | 'setPlan'>;
  writes: Array<{ chatSessionId: string; record: { plan: OpsPlan; reconciledAt?: number } }>;
  failList?: boolean;
}

function fakeBridge(entries: Array<{ chatSessionId: string; record: PersistedPlanRecord }>, failList = false): FakeBridge {
  const writes: FakeBridge['writes'] = [];
  return {
    writes,
    failList,
    bridge: {
      listPlans: async () => (failList
        ? { ok: false, error: 'disk gone' }
        : { ok: true, entries }),
      setPlan: async (chatSessionId, record) => {
        writes.push({ chatSessionId, record });
        return { ok: true };
      },
    },
  };
}

const NOW = 100_000;
const now = () => NOW;

function auditSink() {
  const records: Array<{ chatSessionId: string; input: AuditInput }> = [];
  return {
    records,
    record: (chatSessionId: string, input: AuditInput) => { records.push({ chatSessionId, input }); },
  };
}

// --- the interrupted run ------------------------------------------------------

test('boot marks running steps failed (interrupted) and persists reconciledAt', async () => {
  const plan = planOf([
    makeStep('s1', { status: 'done' }),
    makeStep('s2', { status: 'running', dependsOn: ['s1'] }),
    makeStep('s3', { status: 'approved', dependsOn: ['s2'] }),
  ]);
  const fake = fakeBridge([
    // Stale claim: the owner window died 60 s ago (> 15 s staleness window).
    { chatSessionId: 'chat-1', record: { plan, ownerWindowId: 7, heartbeatAt: NOW - 60_000 } },
  ]);
  const store = new OpsPlanStore();
  store.set(plan);
  const audit = auditSink();

  const reports = await reconcilePlans({ bridge: fake.bridge, store, now, audit });

  assert.equal(reports.length, 1);
  const report = reports[0];
  assert.equal(report.liveOwner, false);
  assert.deepEqual(report.interrupted, ['s2']);
  assert.equal(report.resumable, false);
  assert.equal(report.goal, 'Rolling restart');

  const stored = store.getById('plan-1')!;
  const byId = new Map(stored.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s2')?.status, 'failed');
  assert.equal(byId.get('s2')?.statusReason, INTERRUPTED_REASON);
  // Done and never-started steps are untouched — resume keeps completed work.
  assert.equal(byId.get('s1')?.status, 'done');
  assert.equal(byId.get('s3')?.status, 'approved');
  // The plan itself stays paused-for-resume; nothing auto-runs.
  assert.equal(stored.status, 'executing');
  assert.ok(!stored.steps.some(step => step.status === 'running'));

  // Persisted with the reconcile marker so a later boot does not redo it blindly.
  assert.equal(fake.writes.length, 1);
  assert.equal(fake.writes[0].chatSessionId, 'chat-1');
  assert.equal(fake.writes[0].record.reconciledAt, NOW);
  assert.equal(fake.writes[0].record.plan.steps[1].statusReason, INTERRUPTED_REASON);

  // The reconcile itself is audited (huntianAgent.md: exports show the chain).
  assert.equal(audit.records.length, 1);
  assert.equal(audit.records[0].input.kind, 'plan');
  assert.match(audit.records[0].input.message!, /interrupted/);
});

test('restart preserves only recorded file targets and blocks replay', async () => {
  const attempted = [{ host: 'h1', hostId: 'h1', hostname: 'web-1' }];
  const plan = planOf([makeStep('upload', {
    hosts: ['h1', 'h2'], status: 'running', recovery: { kind: 'unknown', attempted },
    invocation: { capabilityId: 'sftp.upload', args: { remotePath: '/file' } },
  })]);
  const fake = fakeBridge([{ chatSessionId: plan.chatSessionId, record: { plan } }]);
  const store = new OpsPlanStore();
  const [report] = await reconcilePlans({ bridge: fake.bridge, store, now, audit: null });
  assert.equal(report.resumable, false);
  assert.deepEqual(fake.writes[0].record.plan.steps[0].recovery, { kind: 'unknown', attempted });
});

test('a paused plan without running steps is still offered for resume', async () => {
  const plan = planOf([
    makeStep('s1', { status: 'done' }),
    makeStep('s2', { status: 'failed', statusReason: 'nginx: command not found' }),
    makeStep('s3', { status: 'skipped', dependsOn: ['s2'] }),
  ]);
  const fake = fakeBridge([{ chatSessionId: 'chat-1', record: { plan } }]);
  const store = new OpsPlanStore();
  store.set(plan);

  const reports = await reconcilePlans({ bridge: fake.bridge, store, now, audit: null });

  assert.equal(reports.length, 1);
  assert.deepEqual(reports[0].interrupted, []);
  assert.equal(reports[0].resumable, true);
  assert.equal(fake.writes.length, 1);
  assert.equal(fake.writes[0].record.reconciledAt, NOW);
});

// --- live ownership --------------------------------------------------------------

test('a live ownership claim is never touched — the second window stays read-only', async () => {
  const plan = planOf([makeStep('s1', { status: 'running' })]);
  const fake = fakeBridge([
    // Fresh heartbeat: another window is driving this plan right now.
    { chatSessionId: 'chat-1', record: { plan, ownerWindowId: 42, heartbeatAt: NOW - 5_000 } },
  ]);
  const store = new OpsPlanStore();

  const reports = await reconcilePlans({ bridge: fake.bridge, store, now, audit: null });

  assert.equal(reports.length, 1);
  assert.equal(reports[0].liveOwner, true);
  assert.equal(reports[0].ownerWindowId, 42);
  assert.equal(reports[0].resumable, false);
  assert.equal(fake.writes.length, 0);
  // The live plan is not even loaded into this window's store.
  assert.equal(store.getById('plan-1'), undefined);
});

test('exactly at the staleness boundary the claim still counts as live', async () => {
  const plan = planOf([makeStep('s1', { status: 'running' })]);
  const fake = fakeBridge([
    { chatSessionId: 'chat-1', record: { plan, ownerWindowId: 42, heartbeatAt: NOW - 15_000 } },
  ]);
  const reports = await reconcilePlans({ bridge: fake.bridge, store: new OpsPlanStore(), now, audit: null });
  assert.equal(reports[0].liveOwner, true);
  assert.equal(fake.writes.length, 0);
});

test('one heartbeat past the staleness boundary the claim can be taken over', async () => {
  const plan = planOf([makeStep('s1', { status: 'running' })]);
  const fake = fakeBridge([
    { chatSessionId: 'chat-1', record: { plan, ownerWindowId: 42, heartbeatAt: NOW - 15_001 } },
  ]);
  const store = new OpsPlanStore();
  const reports = await reconcilePlans({ bridge: fake.bridge, store, now, audit: null });
  assert.equal(reports[0].liveOwner, false);
  assert.deepEqual(reports[0].interrupted, ['s1']);
  assert.equal(store.getById('plan-1')?.steps[0].status, 'failed');
});

// --- filtering + robustness --------------------------------------------------------

test('plans that are not executing are skipped without a report', async () => {
  const entries = [
    { chatSessionId: 'chat-1', record: { plan: planOf([makeStep('s1')], { status: 'awaiting_approval' }) } },
    { chatSessionId: 'chat-2', record: { plan: planOf([makeStep('s1')], { status: 'completed', id: 'plan-2', chatSessionId: 'chat-2' }) } },
    { chatSessionId: 'chat-3', record: { plan: planOf([makeStep('s1', { status: 'done' })], { status: 'executing', id: 'plan-3', chatSessionId: 'chat-3' }) } },
  ];
  const fake = fakeBridge(entries);
  const reports = await reconcilePlans({ bridge: fake.bridge, store: new OpsPlanStore(), now, audit: null });
  // chat-3 is executing but fully done — nothing interrupted, nothing resumable.
  assert.deepEqual(reports.map((report: PlanReconcileReport) => report.chatSessionId), ['chat-3']);
  assert.deepEqual(reports[0].interrupted, []);
  assert.equal(reports[0].resumable, false);
  // Still stamps reconciledAt so the next boot skips the scan quickly.
  assert.equal(fake.writes.length, 1);
});

test('a plan missing from the store is re-seeded from the persisted record', async () => {
  const plan = planOf([makeStep('s1', { status: 'running' })]);
  const fake = fakeBridge([{ chatSessionId: 'chat-1', record: { plan } }]);
  const store = new OpsPlanStore();
  // No store.set — hydrate did not run; reconcile must cope.

  const reports = await reconcilePlans({ bridge: fake.bridge, store, now, audit: null });
  assert.deepEqual(reports[0].interrupted, ['s1']);
  assert.equal(store.getById('plan-1')?.steps[0].status, 'failed');
});

test('a failing bridge yields no reports and never throws', async () => {
  const fake = fakeBridge([], true);
  const reports = await reconcilePlans({ bridge: fake.bridge, store: new OpsPlanStore(), now, audit: null });
  assert.deepEqual(reports, []);
});

test('a failing setPlan does not lose the in-memory reconcile', async () => {
  const plan = planOf([makeStep('s1', { status: 'running' })]);
  const store = new OpsPlanStore();
  store.set(plan);
  const reports = await reconcilePlans({
    bridge: {
      listPlans: async () => ({ ok: true, entries: [{ chatSessionId: 'chat-1', record: { plan } }] }),
      setPlan: async () => { throw new Error('disk full'); },
    },
    store,
    now,
    audit: null,
  });
  assert.deepEqual(reports[0].interrupted, ['s1']);
  assert.equal(store.getById('plan-1')?.steps[0].statusReason, INTERRUPTED_REASON);
});
