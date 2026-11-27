import test from 'node:test';
import assert from 'node:assert/strict';

import {
  PLAN_PROPOSE_TOOL_NAME,
  PLAN_RESUME_TOOL_NAME,
  planProposeDeclaration,
  planResumeDeclaration,
  createPlanProposeTool,
  createPlanResumeTool,
  validatePlanInput,
  type PlanProposeInput,
} from './planTools';
import { OpsPlanStore, type PlanStep } from '../../../policy/planStore';
import { INTERRUPTED_REASON } from '../../../orchestration/planReconcile';
import { InMemoryPlanGrantStore } from '../../../policy/permissionEngine';
import type {
  InteractionAnswer,
  InteractionRequest,
} from '../../../../shared/interaction/types';
import type { ActingOutcome } from '../../../middleware/types';
import type { RunnerToolCall, ToolEntry, ToolRunner } from '../toolExecutor';
import type { AgentEvent } from '../../../types';

type ExecuteFn = (
  input: PlanProposeInput,
  options: { toolCallId: string; messages?: unknown[]; abortSignal?: AbortSignal },
) => Promise<string>;

type ResumeFn = (
  input: Record<string, never>,
  options: { toolCallId: string; messages?: unknown[]; abortSignal?: AbortSignal },
) => Promise<string>;

/** A plan as the boot reconcile leaves it: `executing`, interrupted step failed. */
function interruptedPlan(overrides: Partial<PlanStep> = {}): PlanStep[] {
  return [
    {
      id: 's1',
      title: 'Read logs',
      hosts: ['sess-1'],
      status: 'done',
      dependsOn: [],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'tail log' } },
    },
    {
      id: 's2',
      title: 'Restart nginx',
      hosts: ['sess-1'],
      status: 'failed',
      statusReason: INTERRUPTED_REASON,
      dependsOn: ['s1'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } },
      ...overrides,
    },
  ];
}

const TWO_STEP_PLAN: PlanProposeInput = {
  goal: 'Restart nginx after checking its logs',
  steps: [
    {
      id: 's1',
      title: 'Read the nginx error log',
      hosts: ['sess-1'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'tail /var/log/nginx/error.log' } },
    },
    {
      id: 's2',
      title: 'Restart nginx',
      hosts: ['sess-1'],
      dependsOn: ['s1'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } },
    },
  ],
};

function fakeRunner(capabilityIds = ['terminal.execute']) {
  const calls: RunnerToolCall[] = [];
  const runner: ToolRunner = {
    lookupToolEntry: (): ToolEntry | undefined => ({ execute: async () => 'ok' }),
    executeToolCall: async (): Promise<ActingOutcome> => ({
      output: { type: 'text', value: 'ok' },
      isError: false,
      preview: 'ok',
    }),
    runToolCall: async (call): Promise<ActingOutcome> => {
      calls.push(call);
      return { output: { type: 'text', value: 'ok' }, isError: false, preview: 'ok' };
    },
    toolNameForCapability: (capabilityId: string) =>
      capabilityIds.includes(capabilityId) ? capabilityId.replace('.', '_') : undefined,
  };
  return { runner, calls };
}

function answered(request: InteractionRequest, overrides: Partial<InteractionAnswer> = {}): InteractionAnswer {
  return {
    interactionId: request.interactionId,
    status: 'answered',
    answeredAt: 1_700_000_000_000,
    ...overrides,
  };
}

interface SetupOptions {
  answers?: Array<(request: InteractionRequest) => InteractionAnswer>;
  capabilityIds?: string[];
  maxApprovalRounds?: number;
}

function setup(options: SetupOptions = {}) {
  const store = new OpsPlanStore();
  const grants = new InMemoryPlanGrantStore();
  const requests: InteractionRequest[] = [];
  const events: AgentEvent[] = [];
  const notices: string[] = [];
  const { runner, calls } = fakeRunner(options.capabilityIds);
  const queue = options.answers
    ?? [request => answered(request, {
      decisions: Object.fromEntries(
        (request.steps ?? []).map(step => [step.id, 'approved' as const]),
      ),
    })];
  const requestInteraction = async (request: InteractionRequest): Promise<InteractionAnswer> => {
    requests.push(request);
    const next = queue.shift();
    return next ? next(request) : answered(request, { status: 'cancelled' });
  };
  const planToolDeps = {
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    permissionMode: 'confirm' as const,
    getRunner: () => runner,
    emit: (event: AgentEvent) => events.push(event),
    pushUserNotice: (text: string) => notices.push(text),
    planStore: store,
    grants,
    requestInteraction,
    ...(options.maxApprovalRounds ? { maxApprovalRounds: options.maxApprovalRounds } : {}),
  };
  const planTool = createPlanProposeTool(planToolDeps);
  const resumeTool = createPlanResumeTool(planToolDeps);
  const execute = planTool.execute as unknown as ExecuteFn;
  const resume = resumeTool.execute as unknown as ResumeFn;
  return { store, grants, requests, events, notices, calls, execute, resume };
}

test('validatePlanInput catches structural problems before any card is raised', () => {
  assert.deepEqual(validatePlanInput({ goal: 'g', steps: [] }), ['At least one step is required.']);
  const errors = validatePlanInput({
    goal: '',
    steps: [
      { id: 's1', title: 'a', invocation: { capabilityId: 'terminal.execute', args: {} } },
      { id: 's1', title: 'b', dependsOn: ['nope', 's1'], invocation: { capabilityId: '' } },
    ],
  });
  assert.ok(errors.some(e => e.includes('goal is required')));
  assert.ok(errors.some(e => e.includes('Duplicate step id "s1"')));
  assert.ok(errors.some(e => e.includes('unknown step "nope"')));
  assert.ok(errors.some(e => e.includes('depends on itself')));
  assert.ok(errors.some(e => e.includes('invocation.capabilityId is required')));
  assert.deepEqual(
    validatePlanInput({
      goal: 'g',
      steps: [
        { id: 's1', title: 'a', dependsOn: ['s2'], invocation: { capabilityId: 'c', args: {} } },
        { id: 's2', title: 'b', dependsOn: ['s1'], invocation: { capabilityId: 'c', args: {} } },
      ],
    }),
    ['dependsOn contains a cycle.'],
  );
});

test('an unequipped capability is rejected before the plan reaches the user', async () => {
  const { store, requests, execute } = setup({ capabilityIds: [] });
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1' });
  assert.match(result, /Plan not created/);
  assert.match(result, /no equipped tool provides capability "terminal.execute"/);
  assert.equal(store.get('chat-1'), undefined);
  assert.equal(requests.length, 0);
});

test('full approval executes every step through the shared runner and completes the plan', async () => {
  const { store, calls, events, execute } = setup();
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1', messages: [] });

  assert.match(result, /2 approved/);
  assert.match(result, /completed: 2 step\(s\) executed successfully/);
  // Dependency order through the scheduler, each replay carrying its grant key.
  assert.deepEqual(calls.map(call => call.toolName), ['terminal_execute', 'terminal_execute']);
  assert.equal(calls[0].plan?.stepId, 's1');
  assert.equal(calls[1].plan?.stepId, 's2');
  assert.equal(typeof calls[0].plan?.invocationHash, 'string');
  const plan = store.get('chat-1');
  assert.equal(plan?.status, 'completed');
  assert.deepEqual(plan?.steps.map(step => step.status), ['done', 'done']);
  // Proposal snapshot + per-step scheduler updates + final snapshot.
  assert.ok(events.filter(e => e.type === 'plan_update').length >= 5);
  assert.equal((events[0] as { itemId: string }).itemId.startsWith('plan_plan_'), true);
});

test('rejection stores the plan as rejected, notifies the loop, and runs nothing', async () => {
  const { store, calls, notices, execute } = setup({
    answers: [request => answered(request, {
      decisions: { s1: 'rejected', s2: 'rejected' },
    })],
  });
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1' });
  assert.match(result, /The user rejected the plan/);
  assert.equal(store.get('chat-1')?.status, 'rejected');
  assert.equal(calls.length, 0);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /do not execute it/);
});

test('a rejected step is dropped and only the surviving approved step executes', async () => {
  const { calls, store, execute } = setup({
    answers: [request => answered(request, {
      decisions: { s1: 'approved', s2: 'rejected' },
    })],
  });
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1' });
  assert.match(result, /1 approved, 1 rejected/);
  // Spec §3: rejecting a later step does not block earlier approved steps —
  // the scheduler replays only steps that ended `approved`.
  assert.equal(calls.length, 1);
  assert.equal(calls[0].plan?.stepId, 's1');
  assert.match(result, /completed: 1 step\(s\) executed successfully/);
  const plan = store.get('chat-1');
  assert.equal(plan?.status, 'completed');
  assert.deepEqual(plan?.steps.map(step => step.status), ['done', 'rejected']);
});

test('deferral leaves the plan awaiting approval without executing', async () => {
  const { store, calls, execute } = setup({
    answers: [request => ({
      interactionId: request.interactionId,
      status: 'deferred',
      answeredAt: 1_700_000_000_000,
    })],
  });
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1' });
  assert.match(result, /deferred approval/);
  assert.match(result, /stays awaiting approval/);
  assert.equal(store.get('chat-1')?.status, 'awaiting_approval');
  assert.equal(calls.length, 0);
});

test('an edited step re-enters approval on a second card, then executes', async () => {
  const { store, requests, calls, execute } = setup({
    answers: [
      request => answered(request, {
        decisions: { s1: 'edited' },
        edits: { s1: { invocation: { capabilityId: 'terminal.execute', args: { command: 'tail -n 50 /var/log/nginx/error.log' } } } },
      }),
      request => answered(request, {
        decisions: { s1: 'approved' },
      }),
    ],
  });
  const single = { goal: 'Read logs', steps: [TWO_STEP_PLAN.steps[0]] };
  const result = await execute(single, { toolCallId: 'call-1' });

  assert.equal(requests.length, 2);
  // Each round is a NEW interaction id — the gate mirror resolves stale ids instantly.
  assert.notEqual(requests[0].interactionId, requests[1].interactionId);
  assert.match(result, /1 approved/);
  assert.match(result, /completed: 1 step/);
  assert.equal(calls.length, 1);
  // The executed args are the EDITED invocation, not the original.
  assert.deepEqual(calls[0].args, { command: 'tail -n 50 /var/log/nginx/error.log' });
  assert.equal(store.get('chat-1')?.status, 'completed');
});

test('edit loops are bounded by maxApprovalRounds', async () => {
  const { store, requests, calls, execute } = setup({
    maxApprovalRounds: 2,
    answers: [
      request => answered(request, { decisions: { s1: 'edited' }, edits: { s1: { title: 'renamed' } } }),
      request => answered(request, { decisions: { s1: 'edited' }, edits: { s1: { title: 'renamed again' } } }),
      () => { throw new Error('must not raise a third card'); },
    ],
  });
  const result = await execute({ goal: 'g', steps: [TWO_STEP_PLAN.steps[0]] }, { toolCallId: 'call-1' });
  assert.equal(requests.length, 2);
  assert.match(result, /stays awaiting approval/);
  assert.equal(store.get('chat-1')?.status, 'awaiting_approval');
  assert.equal(calls.length, 0);
});

test('a proposal is refused while another plan is executing', async () => {
  const { store, requests, execute } = setup();
  store.set({
    id: 'plan_old',
    chatSessionId: 'chat-1',
    goal: 'old',
    steps: [{
      id: 's1',
      title: 'running step',
      hosts: [],
      status: 'running',
      dependsOn: [],
    }],
    status: 'executing',
    createdAt: 1,
    updatedAt: 1,
  });
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1' });
  assert.match(result, /currently executing/);
  assert.equal(requests.length, 0);
  assert.equal(store.get('chat-1')?.id, 'plan_old');
});

test('a proposal against a paused plan points the model at plan_resume', async () => {
  const { store, requests, execute } = setup();
  store.set({
    id: 'plan_old',
    chatSessionId: 'chat-1',
    goal: 'old',
    steps: [{
      id: 's1',
      title: 'failed step',
      hosts: [],
      status: 'failed',
      statusReason: 'boom',
      dependsOn: [],
    }],
    status: 'executing',
    createdAt: 1,
    updatedAt: 1,
  });
  const result = await execute(TWO_STEP_PLAN, { toolCallId: 'call-1' });
  assert.match(result, /paused after a step failure/);
  assert.match(result, /plan_resume/);
  assert.equal(requests.length, 0);
  assert.equal(store.get('chat-1')?.id, 'plan_old');
});

test('a failed step pauses the plan and the scheduler summary reaches the model', async () => {
  const store = new OpsPlanStore();
  const grants = new InMemoryPlanGrantStore();
  const runner: ToolRunner = {
    lookupToolEntry: () => ({ execute: async () => 'ok' }),
    executeToolCall: async () => ({ output: { type: 'text', value: 'ok' }, isError: false, preview: 'ok' }),
    runToolCall: async () => ({
      output: { type: 'error-text', value: 'systemctl: service not found' },
      isError: true,
      preview: 'systemctl: service not found',
    }),
    toolNameForCapability: () => 'terminal_execute',
  };
  const requestInteraction = async (request: InteractionRequest) => answered(request, {
    decisions: { s1: 'approved' },
  });
  const planTool = createPlanProposeTool({
    chatSessionId: 'chat-2',
    permissionMode: 'confirm',
    getRunner: () => runner,
    emit: () => {},
    planStore: store,
    grants,
    requestInteraction,
  });
  const execute = planTool.execute as unknown as ExecuteFn;
  const result = await execute({
    goal: 'g',
    steps: [{
      id: 's1',
      title: 'Restart nginx',
      hosts: ['sess-1'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'systemctl restart nginx' } },
    }],
  }, { toolCallId: 'call-1' });

  assert.match(result, /paused after a step failure/);
  assert.match(result, /FAILED s1: systemctl: service not found/);
  assert.match(result, /propose a repair/);
  // Paused = still executing per spec.md §3.1; the repair cycle demotes it.
  assert.equal(store.get('chat-2')?.status, 'executing');
});

test('the declaration offers plan_propose with a closed schema', () => {
  const declaration = planProposeDeclaration();
  assert.equal(declaration.name, PLAN_PROPOSE_TOOL_NAME);
  assert.equal(PLAN_PROPOSE_TOOL_NAME, 'plan_propose');
  const schema = declaration.inputSchema as { required: string[]; additionalProperties: boolean };
  assert.deepEqual(schema.required, ['goal', 'steps']);
  assert.equal(schema.additionalProperties, false);
  assert.match(declaration.description ?? '', /plan scheduler/);
});

// --- plan_resume (spec.md §3.1 "Reconcile") --------------------------------------

function seedInterruptedPlan(store: OpsPlanStore, status: 'executing' | 'completed' | 'awaiting_approval' = 'executing') {
  store.set({
    id: 'plan_boot',
    chatSessionId: 'chat-1',
    goal: 'Restart nginx after checking its logs',
    steps: interruptedPlan(),
    status,
    createdAt: 1,
    updatedAt: 1,
  });
}

test('plan_resume re-arms interrupted steps through a fresh approval and never re-runs done steps', async () => {
  const { store, grants, requests, calls, resume } = setup();
  seedInterruptedPlan(store);

  const result = await resume({}, { toolCallId: 'call-r1', messages: [] });

  // A fresh approval card was raised — the pre-restart approval does not carry over.
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'plan-approval');
  assert.equal(requests[0].planId, 'plan_boot');
  assert.match(result, /1 approved, 1 already done/);
  assert.match(result, /completed: 1 step\(s\) executed successfully/);

  // Only the interrupted step ran; the done step was never re-executed.
  assert.deepEqual(calls.map(call => call.plan?.stepId), ['s2']);
  const plan = store.get('chat-1');
  assert.equal(plan?.status, 'completed');
  assert.deepEqual(plan?.steps.map(step => step.status), ['done', 'done']);
  // The interrupt reason was cleared when the step re-entered approval.
  assert.equal(plan?.steps[1].statusReason, undefined);
  // A fresh one-shot grant was issued for the re-approved step at approval
  // time (the fake runner does not spend grants, so it is still held).
  assert.equal(grants.size, 1);
});

test('plan_resume on a rejected-at-resume plan executes nothing', async () => {
  const { store, calls, notices, resume } = setup({
    answers: [request => answered(request, {
      decisions: Object.fromEntries((request.steps ?? []).map(step => [step.id, 'rejected' as const])),
    })],
  });
  seedInterruptedPlan(store);

  await resume({}, { toolCallId: 'call-r2' });

  assert.equal(calls.length, 0);
  // The done step is terminal — rejecting everything else cannot un-done it,
  // so the plan is not wholesale 'rejected'; the survivor keeps its record.
  assert.equal(store.get('chat-1')?.steps[0].status, 'done');
  assert.equal(store.get('chat-1')?.steps[1].status, 'rejected');
  assert.equal(notices.length, 0);
});

test('plan_resume without a plan tells the model to propose one', async () => {
  const { requests, resume } = setup();
  const result = await resume({}, { toolCallId: 'call-r3' });
  assert.match(result, /No plan exists/);
  assert.match(result, /plan_propose/);
  assert.equal(requests.length, 0);
});

test('plan_resume refuses a completed plan', async () => {
  const { store, requests, resume } = setup();
  seedInterruptedPlan(store, 'completed');
  const result = await resume({}, { toolCallId: 'call-r4' });
  assert.match(result, /completed; it cannot be resumed/);
  assert.equal(requests.length, 0);
});

test('plan_resume refuses while a step is actively running', async () => {
  const { store, requests, resume } = setup();
  store.set({
    id: 'plan_live',
    chatSessionId: 'chat-1',
    goal: 'g',
    steps: [{
      id: 's1',
      title: 'in flight',
      hosts: [],
      status: 'running',
      dependsOn: [],
      invocation: { capabilityId: 'terminal.execute', args: {} },
    }],
    status: 'executing',
    createdAt: 1,
    updatedAt: 1,
  });
  const result = await resume({}, { toolCallId: 'call-r5' });
  assert.match(result, /actively running right now/);
  assert.equal(requests.length, 0);
});

test('the declaration offers plan_resume with an empty closed schema', () => {
  const declaration = planResumeDeclaration();
  assert.equal(declaration.name, PLAN_RESUME_TOOL_NAME);
  assert.equal(PLAN_RESUME_TOOL_NAME, 'plan_resume');
  const schema = declaration.inputSchema as { properties: Record<string, unknown>; additionalProperties: boolean };
  assert.deepEqual(schema.properties, {});
  assert.equal(schema.additionalProperties, false);
  assert.match(declaration.description ?? '', /re-enters user approval/);
});
