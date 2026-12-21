import test from 'node:test';
import assert from 'node:assert/strict';

import { createPlanModeMiddleware, PLAN_MODE_EXEMPT_TOOLS } from './planModeMiddleware';
import type { ActingContext, ActingOutcome } from './types';
import { OpsPlanStore, type OpsPlan, type PlanStatus } from '../policy/planStore';
import sidebarToolSpecs from '../generated/sidebarToolSpecs.json';

function actingContext(overrides: Partial<ActingContext['call']> = {}): ActingContext {
  return {
    call: {
      toolCallId: 'call-1',
      toolName: 'terminal_execute',
      args: { command: 'systemctl restart nginx' },
      capabilityId: 'terminal.execute',
      policy: { write: true },
      ...overrides,
    },
    stepNumber: 1,
    stepMessages: [],
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
    permissionMode: 'confirm',
  };
}

function storeWithPlan(status: PlanStatus): OpsPlanStore {
  const store = new OpsPlanStore();
  const plan: OpsPlan = {
    id: 'plan-1',
    chatSessionId: 'chat-1',
    goal: 'Restart the web tier',
    steps: [{ id: 's1', title: 'Restart nginx', hosts: ['10.0.0.1'], status: 'approved', dependsOn: [] }],
    status,
    createdAt: 1,
    updatedAt: 1,
  };
  store.set(plan);
  return store;
}

const pass: ActingOutcome = {
  output: { type: 'text', value: 'ok' },
  isError: false,
  preview: 'ok',
};

async function run(store: OpsPlanStore | undefined, ctx: ActingContext) {
  const middleware = createPlanModeMiddleware(store ? { planStore: store } : {});
  let nextCalled = false;
  const outcome = await middleware.onActing!(ctx, async () => {
    nextCalled = true;
    return pass;
  });
  return { outcome, nextCalled };
}

test('writes are blocked while the plan is awaiting approval', async () => {
  const { outcome, nextCalled } = await run(storeWithPlan('awaiting_approval'), actingContext());
  assert.equal(nextCalled, false);
  assert.equal(outcome.isError, true);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.match((outcome.output as { reason: string }).reason, /Plan mode: plan plan-1 is awaiting_approval/);
});

test('every live plan status gates writes', async () => {
  for (const status of ['draft', 'awaiting_approval', 'approved', 'executing'] as const) {
    const { nextCalled } = await run(storeWithPlan(status), actingContext());
    assert.equal(nextCalled, false, `${status} must gate writes`);
  }
});

test('terminal plan statuses let writes through', async () => {
  for (const status of ['completed', 'rejected', 'aborted'] as const) {
    const { nextCalled } = await run(storeWithPlan(status), actingContext());
    assert.equal(nextCalled, true, `${status} must not gate writes`);
  }
});

test('without a plan the middleware is transparent', async () => {
  const { nextCalled } = await run(new OpsPlanStore(), actingContext());
  assert.equal(nextCalled, true);
});

test('reads always pass — the model needs them to build and repair plans', async () => {
  const { nextCalled } = await run(
    storeWithPlan('awaiting_approval'),
    actingContext({ toolName: 'terminal_read', capabilityId: 'terminal.execute', policy: { write: false } }),
  );
  assert.equal(nextCalled, true);

  const noPolicy = await run(
    storeWithPlan('executing'),
    actingContext({ toolName: 'vault_list', capabilityId: 'vault.list', policy: undefined }),
  );
  assert.equal(noPolicy.nextCalled, true);
});

test('plan-scheduler replays carrying a grant key are never gated', async () => {
  const { nextCalled } = await run(
    storeWithPlan('executing'),
    actingContext({ plan: { planId: 'plan-1', stepId: 's1', invocationHash: 'abc' } }),
  );
  assert.equal(nextCalled, true);
});

test('meta tools stay callable while a plan is live', async () => {
  for (const toolName of ['ask_user', 'plan_propose', 'todo_write', 'todo_read']) {
    const { nextCalled } = await run(
      storeWithPlan('awaiting_approval'),
      actingContext({ toolName, capabilityId: toolName, policy: { write: true } }),
    );
    assert.equal(nextCalled, true, `${toolName} must be exempt`);
  }
});

test('the fleet controls stay callable while the rollout they drive is live', async () => {
  for (const toolName of [
    'fleet_rollout_pause',
    'fleet_rollout_resume',
    'fleet_rollout_abort',
    'fleet_rollout_rollback',
  ]) {
    const { nextCalled } = await run(
      storeWithPlan('executing'),
      actingContext({ toolName, capabilityId: toolName.replace(/_/g, '.'), policy: { write: true } }),
    );
    assert.equal(nextCalled, true, `${toolName} must be exempt: a live rollout is a live plan`);
  }
});

test('every fleet write tool the catalog exposes is exempt from the plan gate', () => {
  const fleetWrites = sidebarToolSpecs.filter(
    spec => spec.capabilityId.startsWith('fleet.') && spec.policy.write,
  );
  assert.deepEqual(fleetWrites.map(spec => spec.toolName).sort(), [
    'fleet_architecture_set',
    'fleet_draft_set',
    'fleet_rollout_abort',
    'fleet_rollout_pause',
    'fleet_rollout_resume',
    'fleet_rollout_rollback',
  ]);
  for (const spec of fleetWrites) {
    assert.ok(PLAN_MODE_EXEMPT_TOOLS.has(spec.toolName), `${spec.toolName} would be gated mid-rollout`);
  }
});

test('proposal guard is scoped to an unchanged pause and leaves reads and explicit resume available', async () => {
  const store = storeWithPlan('executing');
  store.setStepStatus('plan-1', 's1', 'failed', 'first failure');
  const guard = createPlanModeMiddleware({ planStore: store, pausedPlanNotice: () => 'Paused' });
  const proposal = actingContext({ toolName: 'plan_propose', policy: undefined });
  const reasoning = { ...proposal, messages: [] };
  const submit = () => guard.onActing!(proposal, async () => pass);
  assert.equal((await submit()).isError, true);
  assert.equal(await guard.onReasoning!(reasoning), undefined);
  for (const offset of [0, 1024, 2048]) {
    const read = actingContext({ toolName: 'tool_output_read', args: { offset }, policy: { write: false } });
    assert.equal(await guard.onActing!(read, async () => pass), pass);
    assert.equal(await guard.onReasoning!(reasoning), undefined);
  }
  store.setStepStatus('plan-1', 's1', 'failed', 'different failure');
  assert.equal((await submit()).isError, true);
  assert.equal(await guard.onReasoning!(reasoning), undefined);
  assert.equal((await submit()).isError, true);
  assert.deepEqual(await guard.onReasoning!(reasoning), { veto: { text: 'Paused' } });
  assert.equal(await guard.onReasoning!({ ...reasoning, turnId: 'next-turn' }), undefined);
  assert.equal(await guard.onReasoning!({ ...reasoning, chatSessionId: 'another-chat' }), undefined);
  assert.equal(await guard.onReasoning!({ ...reasoning, abortSignal: AbortSignal.abort() }), undefined);
  const resume = actingContext({ toolName: 'plan_resume', policy: undefined });
  assert.equal(await guard.onActing!(resume, async () => pass), pass);
  store.setPlanStatus('plan-1', 'aborted');
  assert.equal(await guard.onReasoning!(reasoning), undefined);
  assert.equal(await submit(), pass);
});

test('the proposal guard never intercepts an active step, rollback, or another tool provider', async () => {
  const store = storeWithPlan('executing');
  const guard = createPlanModeMiddleware({ planStore: store, pausedPlanNotice: () => 'Paused' });
  const ctx = actingContext({ toolName: 'plan_propose', policy: undefined });
  store.setStepStatus('plan-1', 's1', 'running');
  assert.equal(await guard.onActing!(ctx, async () => pass), pass);
  store.setStepStatus('plan-1', 's1', 'failed');
  const external = { ...ctx, call: { ...ctx.call, external: true } };
  assert.equal(await guard.onActing!(external, async () => pass), pass);
  store.setPlanStatus('plan-1', 'rolling_back');
  assert.equal(await guard.onActing!(ctx, async () => pass), pass);
});

test('only the plan-owning chat session is gated', async () => {
  const store = storeWithPlan('awaiting_approval');
  const other: ActingContext = { ...actingContext(), chatSessionId: 'chat-2' };
  const { nextCalled } = await run(store, other);
  assert.equal(nextCalled, true);
});
