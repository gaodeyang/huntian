import test from 'node:test';
import assert from 'node:assert/strict';

import {
  OpsPlanStore,
  canonicalJson,
  invocationHash,
  type OpsPlan,
  type PlanStep,
} from './planStore';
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

// --- canonical JSON / invocation hashing (spec.md §3.1) ----------------------

test('canonicalJson sorts object keys recursively and keeps array order', () => {
  assert.equal(
    canonicalJson({ b: 1, a: { d: [3, 1, 2], c: 'x' } }),
    '{"a":{"c":"x","d":[3,1,2]},"b":1}',
  );
  // undefined values are dropped, not serialized as null.
  assert.equal(canonicalJson({ a: undefined, b: 2 }), '{"b":2}');
});

test('invocationHash is deterministic and changes with the invocation', async () => {
  const hash = await invocationHash({ capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } });
  const same = await invocationHash({ args: { command: 'systemctl restart nginx' }, capabilityId: 'terminal.execute' });
  const different = await invocationHash({ capabilityId: 'terminal.execute', args: { command: 'systemctl restart redis' } });
  assert.equal(hash, same);
  assert.notEqual(hash, different);
  assert.match(hash, /^[0-9a-f]{64}$/);
});

// --- store lifecycle ----------------------------------------------------------

test('store indexes plans by chat session and plan id', () => {
  const store = new OpsPlanStore();
  const plan = makePlan([makeStep('s1')]);
  store.set(plan);

  assert.equal(store.get('chat-1')?.id, 'plan-1');
  assert.equal(store.getById('plan-1')?.chatSessionId, 'chat-1');
  assert.equal(store.getById('missing'), undefined);

  store.clear('chat-1');
  assert.equal(store.get('chat-1'), undefined);
  assert.equal(store.getById('plan-1'), undefined);
});

test('mutations notify subscribers and unsubscribe stops notifications', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1')]));
  const seen: string[] = [];
  const unsubscribe = store.subscribe(plan => seen.push(plan.status));

  store.setPlanStatus('plan-1', 'executing');
  store.setStepStatus('plan-1', 's1', 'running');
  unsubscribe();
  store.setPlanStatus('plan-1', 'completed');

  assert.deepEqual(seen, ['executing', 'executing']);
  assert.equal(store.get('chat-1')?.steps[0].status, 'running');
  assert.equal(store.get('chat-1')?.status, 'completed');
});

test('setStepStatus records a status reason for failed steps', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1')]));
  store.setStepStatus('plan-1', 's1', 'failed', 'timeout');
  const step = store.get('chat-1')?.steps[0];
  assert.equal(step?.status, 'failed');
  assert.equal(step?.statusReason, 'timeout');
});

// --- decisions (spec.md §3 rejection semantics) ------------------------------

test('rejecting a step cascades to transitive dependents and overrides approvals', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([
    makeStep('s1'),
    makeStep('s2', { dependsOn: ['s1'] }),
    makeStep('s3', { dependsOn: ['s2'] }),
  ]));

  const plan = store.applyDecisions('plan-1', { s1: 'rejected', s2: 'approved', s3: 'approved' });
  assert.ok(plan);
  const byId = new Map(plan.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s1')?.status, 'rejected');
  assert.equal(byId.get('s2')?.status, 'rejected');
  assert.equal(byId.get('s2')?.statusReason, 'Dependency s1 was rejected.');
  assert.equal(byId.get('s3')?.status, 'rejected');
  // The cascade names the root cause, not the immediate parent.
  assert.equal(byId.get('s3')?.statusReason, 'Dependency s1 was rejected.');
  // Not every step was explicitly rejected by the user, but the cascade took all.
  assert.equal(plan.status, 'rejected');
});

test('rejecting every step moves the plan to rejected', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1'), makeStep('s2')]));
  const plan = store.applyDecisions('plan-1', { s1: 'rejected', s2: 'rejected' });
  assert.equal(plan?.status, 'rejected');
});

test('approving at least one step moves the plan to approved', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1'), makeStep('s2')]));
  const plan = store.applyDecisions('plan-1', { s1: 'approved', s2: 'rejected' });
  assert.equal(plan?.status, 'approved');
  const byId = new Map(plan!.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s1')?.status, 'approved');
  assert.equal(byId.get('s2')?.status, 'rejected');
});

test('an edited decision returns the step to pending for re-approval', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1'), makeStep('s2')]));
  const plan = store.applyDecisions('plan-1', { s1: 'approved', s2: 'edited' });
  const byId = new Map(plan!.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s2')?.status, 'pending');
  // The plan is executable only once every surviving step is approved — an
  // edited step keeps the whole plan awaiting re-approval (spec.md §3.1).
  assert.equal(plan?.status, 'awaiting_approval');
});

test('decisions without approvals keep the plan awaiting approval', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1'), makeStep('s2')]));
  const plan = store.applyDecisions('plan-1', { s1: 'edited', s2: 'edited' });
  assert.equal(plan?.status, 'awaiting_approval');
});

// --- edits (spec.md §3.1 frozen invocation) -----------------------------------

test('an edit that changes the invocation demotes the step and the plan', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([
    makeStep('s1', { status: 'approved', invocation: { capabilityId: 'terminal.execute', args: { command: 'nginx -s reload' } } }),
    makeStep('s2', { status: 'approved' }),
  ], { status: 'approved' }));

  const plan = store.applyEdits('plan-1', {
    s1: { invocation: { capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } } },
  });
  const byId = new Map(plan!.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s1')?.status, 'pending');
  assert.equal(byId.get('s1')?.statusReason, undefined);
  assert.equal(byId.get('s2')?.status, 'approved');
  assert.equal(plan?.status, 'awaiting_approval');
});

test('a metadata-only edit keeps the step approved and the plan untouched', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([
    makeStep('s1', { status: 'approved', invocation: { capabilityId: 'terminal.execute', args: { command: 'uptime' } } }),
  ], { status: 'approved' }));

  const plan = store.applyEdits('plan-1', { s1: { title: 'Check uptime', detail: 'read-only probe' } });
  assert.equal(plan?.steps[0].status, 'approved');
  assert.equal(plan?.steps[0].title, 'Check uptime');
  assert.equal(plan?.status, 'approved');
});

test('applyEdits cannot change the step id or bypass a cascade rejection', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1', { status: 'rejected' })]));
  const plan = store.applyEdits('plan-1', {
    s1: { id: 'hacked', status: 'approved' } as unknown as Partial<Omit<PlanStep, 'id' | 'status'>>,
  });
  assert.equal(plan?.steps[0].id, 's1');
  assert.equal(plan?.steps[0].status, 'rejected');
});

// --- contradiction detection (interactions.md §4.5) ---------------------------

test('detectContradictions flags approving a step whose dependency is rejected', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]));
  const contradictions = store.detectContradictions('plan-1', { s1: 'rejected', s2: 'approved' });
  assert.deepEqual(contradictions, ['Step s2 depends on rejected step s1.']);
});

test('detectContradictions also sees rejections already persisted in the store', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1', { status: 'rejected' }), makeStep('s2', { dependsOn: ['s1'] })]));
  const contradictions = store.detectContradictions('plan-1', { s2: 'approved' });
  assert.deepEqual(contradictions, ['Step s2 depends on rejected step s1.']);
});

test('detectContradictions is empty for consistent batches', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]));
  assert.deepEqual(store.detectContradictions('plan-1', { s1: 'approved', s2: 'approved' }), []);
  assert.deepEqual(store.detectContradictions('missing-plan', { s1: 'approved' }), []);
});

// --- compaction survival ------------------------------------------------------

test('toReinjectionText summarizes the live plan and disappears when finished', () => {
  const store = new OpsPlanStore();
  store.set(makePlan([
    makeStep('s1', { status: 'done' }),
    makeStep('s2', { status: 'failed', statusReason: 'timeout', dependsOn: ['s1'] }),
  ]));

  const text = store.toReinjectionText('chat-1');
  assert.ok(text);
  assert.match(text, /Active plan plan-1 \(awaiting_approval\): Restart the web tier/);
  assert.match(text, /\(done\) s1: Step s1/);
  assert.match(text, /\(failed\) s2: Step s2 \[depends on s1\] — timeout/);

  store.setPlanStatus('plan-1', 'completed');
  assert.equal(store.toReinjectionText('chat-1'), undefined);
  store.setPlanStatus('plan-1', 'rejected');
  assert.equal(store.toReinjectionText('chat-1'), undefined);
  assert.equal(store.toReinjectionText('chat-missing'), undefined);
});

// --- parked (deferred) questions (interactions.md §4.6) ------------------------

test('parked questions sort by parkedAt and clear with the chat session', () => {
  const store = new OpsPlanStore();
  store.parkQuestion({ interactionId: 'int-b', chatSessionId: 'chat-1', request, parkedAt: 200, reissueCount: 0 });
  store.parkQuestion({ interactionId: 'int-a', chatSessionId: 'chat-1', request, parkedAt: 100, reissueCount: 0 });
  store.parkQuestion({ interactionId: 'int-c', chatSessionId: 'chat-2', request, parkedAt: 50, reissueCount: 0 });

  assert.deepEqual(
    store.getParkedQuestions('chat-1').map(question => question.interactionId),
    ['int-a', 'int-b'],
  );

  store.clear('chat-1');
  assert.deepEqual(store.getParkedQuestions('chat-1'), []);
  assert.equal(store.getParkedQuestions('chat-2').length, 1);
});

test('subscribeParked fires on every parked-set change and only then', () => {
  const store = new OpsPlanStore();
  const seen: string[] = [];
  const unsubscribe = store.subscribeParked(chatSessionId => { seen.push(chatSessionId); });

  store.parkQuestion({ interactionId: 'int-1', chatSessionId: 'chat-1', request, parkedAt: 100, reissueCount: 0 });
  store.reissueParkedQuestion('int-1');
  store.recordParkedAnswer('chat-1', 'int-1', { interactionId: 'int-1', status: 'answered', answeredAt: 1 });
  store.parkQuestion({ interactionId: 'int-2', chatSessionId: 'chat-1', request, parkedAt: 200, reissueCount: 0 });
  store.unparkQuestion('int-2');
  // A clear with no parked questions left must not notify.
  store.clear('chat-1');
  assert.deepEqual(seen, ['chat-1', 'chat-1', 'chat-1', 'chat-1', 'chat-1']);

  store.parkQuestion({ interactionId: 'int-3', chatSessionId: 'chat-1', request, parkedAt: 300, reissueCount: 0 });
  store.clear('chat-1');
  assert.equal(seen.length, 7);

  unsubscribe();
  store.parkQuestion({ interactionId: 'int-4', chatSessionId: 'chat-1', request, parkedAt: 400, reissueCount: 0 });
  assert.equal(seen.length, 7);
});

test('reissueParkedQuestion mints a fresh interaction id each time', () => {
  const store = new OpsPlanStore();
  store.parkQuestion({ interactionId: 'int-1', chatSessionId: 'chat-1', request, parkedAt: 100, reissueCount: 0 });

  // The gate mirror resolves already-answered ids instantly, so re-raising
  // must use a new id (gate.ts findMirroredOutcome).
  assert.equal(store.reissueParkedQuestion('int-1'), 'int-1_r1');
  assert.equal(store.reissueParkedQuestion('int-1'), 'int-1_r2');
  assert.equal(store.reissueParkedQuestion('int-missing'), undefined);

  store.unparkQuestion('int-1');
  assert.deepEqual(store.getParkedQuestions('chat-1'), []);
});

test('a late parked answer drains as a user-message injection, once', () => {
  const store = new OpsPlanStore();
  store.parkQuestion({ interactionId: 'int-1', chatSessionId: 'chat-1', request, parkedAt: 100, reissueCount: 0 });
  store.recordParkedAnswer('chat-1', 'int-1', {
    interactionId: 'int-1',
    status: 'answered',
    value: '/var/log/nginx',
    answeredAt: 300,
  });

  // Recording the answer unparks the question.
  assert.deepEqual(store.getParkedQuestions('chat-1'), []);

  assert.deepEqual(store.takeParkedAnswerMessages('chat-1'), [
    '[Answer to parked question int-1: "/var/log/nginx"]',
  ]);
  // Drained — a second turn start must not re-inject.
  assert.deepEqual(store.takeParkedAnswerMessages('chat-1'), []);
});

test('parked answers render form answers and missing values', () => {
  const store = new OpsPlanStore();
  store.recordParkedAnswer('chat-1', 'int-2', {
    interactionId: 'int-2',
    status: 'answered',
    answers: { q1: { answers: ['nginx'] } },
    answeredAt: 1,
  });
  store.recordParkedAnswer('chat-1', 'int-3', {
    interactionId: 'int-3',
    status: 'answered',
    answeredAt: 2,
  });
  assert.deepEqual(store.takeParkedAnswerMessages('chat-1'), [
    '[Answer to parked question int-2: {"q1":{"answers":["nginx"]}}]',
    '[Answer to parked question int-3: (no value)]',
  ]);
});
