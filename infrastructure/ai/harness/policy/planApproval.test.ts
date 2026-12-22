import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyPlanAnswer,
  buildPlanApprovalRequest,
  requestPlanApproval,
  toPlanStepViews,
  type PlanApprovalEvent,
} from './planApproval';
import {
  OpsPlanStore,
  invocationHash,
  type OpsPlan,
  type PlanStep,
} from './planStore';
import { InMemoryPlanGrantStore } from './permissionEngine';
import type {
  InteractionAnswer,
  InteractionRequest,
  StepDecision,
} from '../../shared/interaction/types';

function makeStep(id: string, overrides: Partial<PlanStep> = {}): PlanStep {
  return {
    id,
    title: `Step ${id}`,
    hosts: ['10.0.0.1'],
    status: 'pending',
    dependsOn: [],
    invocation: { capabilityId: 'terminal.execute', args: { command: `echo ${id}` } },
    ...overrides,
  };
}

function setup(steps: PlanStep[], overrides: Partial<OpsPlan> = {}) {
  const store = new OpsPlanStore();
  const grants = new InMemoryPlanGrantStore();
  const plan: OpsPlan = {
    id: 'plan-1',
    chatSessionId: 'chat-1',
    goal: 'Restart the web tier',
    steps,
    status: 'awaiting_approval',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
  store.set(plan);
  return { store, grants, plan };
}

function answered(
  interactionId: string,
  fields: Partial<InteractionAnswer> = {},
): InteractionAnswer {
  return { interactionId, status: 'answered', answeredAt: 2, ...fields };
}

function fakeGate(answer: InteractionAnswer) {
  const requests: InteractionRequest[] = [];
  return {
    requests,
    requestInteraction: async (request: InteractionRequest) => {
      requests.push(request);
      return { ...answer, interactionId: request.interactionId };
    },
  };
}

// --- request shape (interactions.md §4.5) -------------------------------------

test('buildPlanApprovalRequest carries the frozen invocations to the card', () => {
  const { plan } = setup([
    makeStep('s1'),
    makeStep('s2', { dependsOn: ['s1'], detail: 'after nginx is up', invocation: undefined }),
  ]);

  const request = buildPlanApprovalRequest(plan, { turnId: 'turn-1', interactionId: 'fixed-id' });
  assert.equal(request.interactionId, 'fixed-id');
  assert.equal(request.kind, 'plan-approval');
  assert.equal(request.source, 'huntian');
  assert.equal(request.backend, 'policy-ops');
  assert.equal(request.chatSessionId, 'chat-1');
  assert.equal(request.turnId, 'turn-1');
  assert.equal(request.title, 'Restart the web tier');
  assert.equal(request.planId, 'plan-1');
  // The card outlives the turn — approval may come after a restart.
  assert.equal(request.persistence, 'session');
  assert.equal(request.allowDefer, true);
  assert.deepEqual(request.steps, toPlanStepViews(plan));
  assert.deepEqual(request.steps?.[0].invocation, {
    capabilityId: 'terminal.execute',
    args: { command: 'echo s1' },
  });
  assert.deepEqual(request.steps?.[1].dependsOn, ['s1']);
  assert.equal(request.steps?.[1].invocation, undefined);
});

test('the restore pair reaches the card, so the operator sees the undo before approving', () => {
  const { plan } = setup([
    makeStep('s1', {
      restore: {
        backupCommand: 'cp nginx.conf nginx.conf.bak',
        restoreCommand: 'cp nginx.conf.bak nginx.conf',
      },
    }),
  ]);

  const request = buildPlanApprovalRequest(plan, { interactionId: 'fixed-id' });
  // The card shows the pair, but the backup and the undo are frozen
  // invocations of their own — the card must not imply one command covers both.
  assert.deepEqual(request.steps?.[0].restore, {
    backupCommand: 'cp nginx.conf nginx.conf.bak',
    restoreCommand: 'cp nginx.conf.bak nginx.conf',
  });
  assert.deepEqual(request.steps?.[0].invocation, {
    capabilityId: 'terminal.execute',
    args: { command: 'echo s1' },
  });
});

test('generated interaction ids differ per attempt so re-approval is not mirror-resolved', context => {
  context.mock.method(Date, 'now', () => 123);
  const { plan } = setup([makeStep('s1')]);
  const seen = new Set<string>();
  for (let i = 0; i < 3; i += 1) {
    const id = buildPlanApprovalRequest(plan).interactionId;
    assert.match(id, /^plan-approval_plan-1_/);
    seen.add(id);
  }
  assert.equal(seen.size, 3);
});

test('a repair cannot edit or grant a step already completed', async () => {
  const done = makeStep('s1', { status: 'done' });
  const { plan, store, grants } = setup([done, makeStep('s2')]);
  assert.deepEqual(buildPlanApprovalRequest(plan).steps?.map(step => step.id), ['s2']);
  await applyPlanAnswer(plan.id, answered('r', {
    edits: { s1: { invocation: { capabilityId: 'terminal.execute', args: { command: 'changed' } } } },
    decisions: { s1: 'approved', s2: 'approved' },
  }), { planStore: store, grants });
  assert.deepEqual(store.getById(plan.id)?.steps[0], done);
  assert.equal(grants.size, 1);
});

// --- happy path ----------------------------------------------------------------

test('approving every step issues one-shot grants keyed by the frozen invocation', async () => {
  const { store, grants } = setup([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]);

  const outcome = await applyPlanAnswer('plan-1', answered('int-1', {
    decisions: { s1: 'approved', s2: 'approved' } satisfies Record<string, StepDecision>,
  }), { planStore: store, grants });

  assert.equal(outcome.status, 'answered');
  assert.equal(outcome.plan?.status, 'approved');
  assert.deepEqual(outcome.contradictions, []);
  assert.match(outcome.summary, /2 approved/);

  const key = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: 'echo s1' },
      host: '10.0.0.1',
    }),
  };
  // One-shot: the engine spends it on first use.
  assert.equal(grants.tryConsume(key), true);
  assert.equal(grants.tryConsume(key), false);
});

test('a grant is bound to one machine — the same command elsewhere is not covered', async () => {
  const { store, grants } = setup([
    makeStep('s1', { hosts: ['10.0.0.1', '10.0.0.2'] }),
  ]);

  await applyPlanAnswer('plan-1', answered('int-1', { decisions: { s1: 'approved' } }), { planStore: store, grants });

  // One grant per target host, each hashing the same command with a different host.
  assert.equal(grants.size, 2);
  for (const host of ['10.0.0.1', '10.0.0.2']) {
    const key = {
      planId: 'plan-1',
      stepId: 's1',
      invocationHash: await invocationHash({
        capabilityId: 'terminal.execute',
        args: { command: 'echo s1' },
        host,
      }),
    };
    assert.equal(grants.tryConsume(key), true, host);
  }
  // A third machine the user never saw gets nothing.
  const stranger = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: 'echo s1' },
      host: '10.0.0.9',
    }),
  };
  assert.equal(grants.tryConsume(stranger), false);
});

test('a command health check is granted per host too — the card showed it', async () => {
  const { store, grants } = setup([
    makeStep('s1', {
      hosts: ['10.0.0.1'],
      rollout: {
        strategy: 'batch',
        batchSize: 1,
        healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
        onFailure: 'pause',
      },
    }),
  ]);

  await applyPlanAnswer('plan-1', answered('int-1', { decisions: { s1: 'approved' } }), { planStore: store, grants });

  assert.equal(grants.size, 2);
  const probe = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: 'curl -sf localhost/health' },
      host: '10.0.0.1',
    }),
  };
  assert.equal(grants.tryConsume(probe), true);
});

// --- rejection cascade + contradictions ----------------------------------------

test('approving a step whose dependency is rejected is contradicted and cascaded', async () => {
  const { store, grants } = setup([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]);

  const outcome = await applyPlanAnswer('plan-1', answered('int-1', {
    decisions: { s1: 'rejected', s2: 'approved' },
  }), { planStore: store, grants });

  assert.deepEqual(outcome.contradictions, ['Step s2 depends on rejected step s1.']);
  const byId = new Map(outcome.plan!.steps.map(step => [step.id, step]));
  assert.equal(byId.get('s2')?.status, 'rejected');
  assert.equal(outcome.plan?.status, 'rejected');
  assert.match(outcome.summary, /rejected the plan/);
  assert.equal(grants.size, 0);
});

// --- edits (spec.md §3.1 frozen invocation) ------------------------------------

test('an edited invocation voids the old grant and re-approval issues the new one', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  const oldInvocation = { capabilityId: 'terminal.execute', args: { command: 'echo s1' } };
  const newInvocation = { capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } };

  // First round: approve and hold the grant.
  await applyPlanAnswer('plan-1', answered('int-1', { decisions: { s1: 'approved' } }), { planStore: store, grants });
  const oldKey = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({ ...oldInvocation, host: '10.0.0.1' }),
  };
  assert.equal(grants.size, 1);

  // Second round (repair / re-approval): the user edits the command and approves it.
  const outcome = await applyPlanAnswer('plan-1', answered('int-2', {
    edits: { s1: { invocation: newInvocation } },
    decisions: { s1: 'approved' },
  }), { planStore: store, grants });

  assert.equal(outcome.plan?.steps[0].status, 'approved');
  assert.deepEqual(outcome.plan?.steps[0].invocation, newInvocation);
  // The old frozen invocation can no longer be executed on the grant...
  assert.equal(grants.tryConsume(oldKey), false);
  // ...but the edited one can, exactly once.
  const newKey = {
    planId: 'plan-1',
    stepId: 's1',
    invocationHash: await invocationHash({ ...newInvocation, host: '10.0.0.1' }),
  };
  assert.equal(grants.tryConsume(newKey), true);
});

test('an edited rollout voids the grants the previous shape froze', async () => {
  const { store, grants } = setup([
    makeStep('s1', {
      hosts: ['10.0.0.1'],
      rollout: { strategy: 'batch', batchSize: 1, onFailure: 'pause' },
    }),
  ]);
  await applyPlanAnswer('plan-1', answered('int-1', { decisions: { s1: 'approved' } }), { planStore: store, grants });
  assert.equal(grants.size, 1);

  // Widening the batch is not what the user approved, even though the command
  // and the target list are unchanged.
  const outcome = await applyPlanAnswer('plan-1', answered('int-2', {
    edits: { s1: { rollout: { strategy: 'batch', batchSize: 8, onFailure: 'pause' } } },
  }), { planStore: store, grants });

  assert.equal(outcome.plan?.steps[0].status, 'pending');
  assert.equal(grants.size, 0);
});

test('an edited decision returns the step to pending with no grant', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  await applyPlanAnswer('plan-1', answered('int-1', { decisions: { s1: 'approved' } }), { planStore: store, grants });
  assert.equal(grants.size, 1);

  const outcome = await applyPlanAnswer('plan-1', answered('int-2', {
    edits: { s1: { invocation: { capabilityId: 'terminal.execute', args: { command: 'echo edited' } } } },
    decisions: { s1: 'edited' },
  }), { planStore: store, grants });

  assert.equal(outcome.plan?.steps[0].status, 'pending');
  assert.equal(outcome.plan?.status, 'awaiting_approval');
  assert.equal(grants.size, 0);
  assert.match(outcome.summary, /awaiting re-approval/);
});

test('a metadata-only edit keeps the approval and the grant intact', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  await applyPlanAnswer('plan-1', answered('int-1', { decisions: { s1: 'approved' } }), { planStore: store, grants });

  const outcome = await applyPlanAnswer('plan-1', answered('int-2', {
    edits: { s1: { title: 'Probe uptime' } },
    decisions: { s1: 'approved' },
  }), { planStore: store, grants });

  assert.equal(outcome.plan?.steps[0].status, 'approved');
  assert.equal(outcome.plan?.steps[0].title, 'Probe uptime');
  assert.equal(grants.size, 1);
});

// --- non-answered statuses -------------------------------------------------------

test('a deferred answer leaves the plan awaiting approval', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  const outcome = await applyPlanAnswer('plan-1', {
    interactionId: 'int-1',
    status: 'deferred',
    answeredAt: 2,
  }, { planStore: store, grants });

  assert.equal(outcome.status, 'deferred');
  assert.equal(outcome.plan?.status, 'awaiting_approval');
  assert.equal(grants.size, 0);
  assert.match(outcome.summary, /deferred approval/);
});

test('an unknown plan is reported gracefully', async () => {
  const store = new OpsPlanStore();
  const outcome = await applyPlanAnswer('plan-missing', answered('int-1', {
    decisions: { s1: 'approved' },
  }), { planStore: store, grants: new InMemoryPlanGrantStore() });
  assert.equal(outcome.plan, undefined);
  assert.match(outcome.summary, /no longer exists/);
});

// --- end-to-end through the gate ---------------------------------------------------

test('requestPlanApproval raises the card and applies the answer', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  const gate = fakeGate(answered('int-1', { decisions: { s1: 'approved' } }));

  const outcome = await requestPlanApproval('plan-1', {
    planStore: store,
    grants,
    requestInteraction: gate.requestInteraction,
  }, { turnId: 'turn-9' });

  assert.equal(gate.requests.length, 1);
  assert.equal(gate.requests[0].kind, 'plan-approval');
  assert.equal(gate.requests[0].turnId, 'turn-9');
  assert.equal(outcome.plan?.status, 'approved');
  assert.equal(grants.size, 1);
});

test('a stale approval cannot grant a new or altered plan', async () => {
  for (const changed of [false, true]) {
    const { store, grants, plan } = setup([makeStep('s1')]);
    const result = await requestPlanApproval(plan.id, { planStore: store, grants,
      requestInteraction: async request => {
        if (changed) store.set({ ...plan, goal: 'changed' });
        return answered(changed ? request.interactionId : 'old-card', { decisions: { s1: 'approved' } });
      },
    });
    assert.equal(result.status, 'cancelled');
    assert.equal(grants.size, 0);
    assert.equal(store.getById(plan.id)?.status, 'awaiting_approval');
  }
});

test('requestPlanApproval for a missing plan never raises a card', async () => {
  const gate = fakeGate(answered('int-1'));
  const outcome = await requestPlanApproval('plan-missing', {
    planStore: new OpsPlanStore(),
    requestInteraction: gate.requestInteraction,
  });
  assert.equal(gate.requests.length, 0);
  assert.equal(outcome.status, 'cancelled');
});

// --- audit event sink ----------------------------------------------------------------

test('onEvent reports one approval per decision plus the net plan transition', async () => {
  const { store, grants } = setup([makeStep('s1'), makeStep('s2', { dependsOn: ['s1'] })]);
  const events: PlanApprovalEvent[] = [];

  await applyPlanAnswer('plan-1', answered('int-1', {
    decisions: { s1: 'approved', s2: 'rejected' },
  }), { planStore: store, grants, onEvent: event => events.push(event) });

  // Partial approval keeps the plan executable for the surviving steps —
  // only an all-rejected plan transitions to 'rejected'.
  assert.deepEqual(
    events.map(event => [event.type, event.stepId ?? event.status, event.decision ?? '']),
    [
      ['approval', 's1', 'approved'],
      ['approval', 's2', 'rejected'],
      ['plan', 'approved', ''],
    ],
  );
  assert.match(events[2].summary!, /1 approved, 1 rejected/);
});

test('onEvent reports a non-answered outcome as a plan transition only', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  const events: PlanApprovalEvent[] = [];

  await applyPlanAnswer('plan-1', {
    interactionId: 'int-1',
    status: 'deferred',
    answeredAt: 2,
  }, { planStore: store, grants, onEvent: event => events.push(event) });

  assert.equal(events.length, 1);
  assert.deepEqual(
    { type: events[0].type, status: events[0].status },
    { type: 'plan', status: 'deferred' },
  );
});

test('a delayed approval cannot reopen an ended plan or reissue grants', async () => {
  const { store, grants } = setup([makeStep('s1')]);
  store.setPlanStatus('plan-1', 'aborted');
  const result = await applyPlanAnswer('plan-1', answered('old', { decisions: { s1: 'approved' } }), { planStore: store, grants });
  assert.equal(result.status, 'cancelled');
  assert.equal(store.getById('plan-1')?.status, 'aborted');
  assert.equal(grants.size, 0);
});
