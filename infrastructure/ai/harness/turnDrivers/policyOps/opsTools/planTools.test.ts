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
  type PlanResumeInput,
} from './planTools';
import { OpsPlanStore, invocationHash, type PlanStep } from '../../../policy/planStore';
import {
  _resetFleetTargetResolverForTests,
  setFleetTargetResolver,
} from '../../../fleet/targetRegistry';
import { FleetRolloutRegistry } from '../../../fleet/rolloutRegistry';
import { FleetRunStore, type FleetRunRecord } from '../../../fleet/runStore';
import type { FleetTarget } from '../../../fleet/types';
import { INTERRUPTED_REASON } from '../../../orchestration/planReconcile';
import { InMemoryPlanGrantStore } from '../../../policy/permissionEngine';
import type { AuditInput, AuditSink } from '../../../policy/auditLog';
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
  input: PlanResumeInput,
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

function fakeRunner(
  capabilityIds = ['terminal.execute'],
  outcomeFor?: (call: RunnerToolCall) => ActingOutcome,
) {
  const calls: RunnerToolCall[] = [];
  const ok: ActingOutcome = { output: { type: 'text', value: 'ok' }, isError: false, preview: 'ok' };
  const runner: ToolRunner = {
    lookupToolEntry: (): ToolEntry | undefined => ({ execute: async () => 'ok' }),
    executeToolCall: async (): Promise<ActingOutcome> => ok,
    runToolCall: async (call): Promise<ActingOutcome> => {
      calls.push(call);
      return outcomeFor ? outcomeFor(call) : call.toolName === 'terminal_execute' ? execOutcome(0) : ok;
    },
    toolNameForCapability: (capabilityId: string) =>
      capabilityIds.includes(capabilityId) ? capabilityId.replace('.', '_') : undefined,
  };
  return { runner, calls };
}

/** What `terminal.execute` really returns — a rollout step is graded on this. */
function execOutcome(exitCode: number): ActingOutcome {
  const value = { stdout: '', stderr: '', exitCode, command: 'c', sessionId: 's' };
  return { output: { type: 'json', value }, isError: false, preview: `exit ${exitCode}` };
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
  outcomeFor?: (call: RunnerToolCall) => ActingOutcome;
  resolveSession?: (host: string) => Promise<{ sessionId?: string; hostId?: string; hostname?: string; error?: string }>;
  rollouts?: FleetRolloutRegistry;
}

/** The registry the app hands the plan tool, over storage that never persists. */
function makeRegistry(audit?: AuditSink): FleetRolloutRegistry {
  let runs: FleetRunRecord[] = [];
  return new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: { read: () => runs, write: next => { runs = next; } },
      now: () => 1000,
    }),
    now: () => 1000,
    ...(audit ? { audit } : {}),
  });
}

/** Every rollout audit record the registry wrote, with the session it was keyed under. */
interface AuditEntry {
  chatSessionId: string;
  input: AuditInput;
}

function recordingSink(entries: AuditEntry[]): AuditSink {
  return { record: (chatSessionId, input) => { entries.push({ chatSessionId, input }); } };
}

function setup(options: SetupOptions = {}) {
  const store = new OpsPlanStore();
  const grants = new InMemoryPlanGrantStore();
  const requests: InteractionRequest[] = [];
  const events: AgentEvent[] = [];
  const notices: string[] = [];
  const { runner, calls } = fakeRunner(options.capabilityIds, options.outcomeFor);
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
    ...(options.resolveSession ? { resolveSession: options.resolveSession } : {}),
    ...(options.maxApprovalRounds ? { maxApprovalRounds: options.maxApprovalRounds } : {}),
    ...(options.rollouts ? { rollouts: options.rollouts } : {}),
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
  const events: AgentEvent[] = [];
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
    emit: event => events.push(event),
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

  assert.equal(events.filter(e => e.type === 'plan_update').at(-1)?.status, 'failed');
  assert.match(result, /paused after a step failure/);
  assert.match(result, /FAILED s1: systemctl: service not found/);
  assert.match(result, /outcome unknown/i);
  assert.match(result, /end.*paused plan/);
  assert.doesNotMatch(result, /propose a repair/);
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

test('an interrupted write cannot be replayed by plan_resume even with an approving gate', async () => {
  const { store, requests, calls, resume } = setup();
  seedInterruptedPlan(store);
  const before = store.get('chat-1');
  assert.match(await resume({}, { toolCallId: 'retry' }), /unknown/i);
  assert.equal(store.get('chat-1'), before);
  assert.equal(requests.length, 0);
  assert.equal(calls.length, 0);
});

test('lost SFTP receipt requires fresh approval for stat and never replays or assumes the original write', async () => {
  for (const mode of ['match', 'different', 'changed-host', 'changed-address', 'denied', 'cached', 'stopped']) {
    const controller = new AbortController();
    const approve = (request: InteractionRequest) => answered(request, { decisions: { create: 'approved' } });
    let lookups = 0;
    const { execute, resume, store, requests, calls, grants } = setup({
      capabilityIds: ['sftp.mkdir', 'sftp.stat'],
      resolveSession: async host => {
        lookups++;
        return { sessionId: `session-${lookups}`, hostId: lookups > 1 && mode === 'changed-host' ? 'other' : host,
          hostname: lookups > 1 && mode === 'changed-address' ? 'new' : 'original' };
      },
      answers: [approve, request => {
        if (mode === 'stopped') controller.abort();
        return mode === 'denied' ? answered(request, { decisions: { create: 'rejected' } }) : approve(request);
      }],
      outcomeFor: call => call.toolName === 'sftp_mkdir'
        ? { isError: true, preview: 'lost', output: { type: 'error-text', value: 'lost' } }
        : { isError: false, preview: 'stat', output: { type: 'json', value: {
          ok: true, stat: { type: mode === 'different' ? 'file' : 'directory' }, replayedCompletedResult: mode === 'cached',
        } } },
    });
    await execute({ goal: 'create', steps: [{ id: 'create', title: 'create', hosts: ['h1'],
      invocation: { capabilityId: 'sftp.mkdir', args: { path: '/example' } } }] }, { toolCallId: 'one' });
    const result = await resume({}, { toolCallId: 'two', abortSignal: controller.signal });
    assert.equal(requests.length, 2, mode);
    assert.deepEqual(requests[1].steps?.[0].invocation, { capabilityId: 'sftp.stat', args: { path: '/example' } });
    assert.deepEqual(calls.map(c => c.toolName), ['match', 'different', 'cached'].includes(mode) ? ['sftp_mkdir', 'sftp_stat'] : ['sftp_mkdir'], mode);
    assert.equal(store.get('chat-1')?.steps[0].status, 'failed');
    assert.equal(grants.size, 0);
    if (mode === 'match') assert.match(result, /directory present/i);
    else assert.doesNotMatch(result, /directory present/i);
    assert.doesNotMatch(result, /\/example/);
  }
});

test('a previously approved but unstarted step needs its own new approval', async () => {
  const { store, grants, calls, resume } = setup({
    answers: [request => answered(request, { decisions: { s2: 'approved' } })],
  });
  seedInterruptedPlan(store);
  const before = store.get('chat-1')!;
  store.set({ ...before, steps: [...interruptedPlan({ statusReason: 'unreachable' }), {
    ...before.steps[1], id: 's3', status: 'approved', statusReason: undefined, dependsOn: ['s2'],
  }] });
  const stale = { planId: before.id, stepId: 's3', invocationHash: 'previous' };
  grants.add(stale);
  await resume({}, { toolCallId: 'retry' });
  assert.equal(grants.has(stale), false);
  assert.equal(calls.length, 0);
  assert.deepEqual(store.get('chat-1')?.steps.map(s => s.status), ['done', 'approved', 'pending']);
});

test('a failed probe rechecks only the changed batch; remaining changes need separate approval', async () => {
  let probes = 0;
  const approve = (request: InteractionRequest) => answered(request, { decisions: { deploy: 'approved' } });
  const { execute, resume, store, requests, calls } = setup({
    answers: [approve, approve, approve],
    resolveSession: async host => ({ sessionId: host }),
    outcomeFor: call => execOutcome(call.args.command === 'probe' && ++probes === 1 ? 1 : 0),
  });
  await execute({ goal: 'deploy', steps: [{
    id: 'deploy', title: 'Apply change', hosts: ['a', 'b'],
    invocation: { capabilityId: 'terminal.execute', args: { command: 'change' } },
    rollout: { strategy: 'batch', batchSize: 1, healthCheck: { kind: 'command', command: 'probe' }, onFailure: 'pause' },
  }] }, { toolCallId: 'initial' });
  const actions = () => calls.map(call => `${call.args.command}@${call.args.sessionId}`);
  assert.deepEqual(actions(), ['change@a', 'probe@a']);
  assert.equal(store.get('chat-1')?.steps[0].recovery?.kind, 'verify');
  await resume({}, { toolCallId: 'verify' });
  assert.deepEqual(requests[1].steps?.map(step => [step.hosts, step.invocation?.args]), [[['a'], { command: 'probe' }]]);
  assert.deepEqual(actions(), ['change@a', 'probe@a', 'probe@a']);
  assert.equal(store.get('chat-1')?.status, 'executing');
  await resume({}, { toolCallId: 'remaining' });
  assert.deepEqual(requests[2].steps?.[0].hosts, ['b']);
  assert.deepEqual(actions(), ['change@a', 'probe@a', 'probe@a', 'change@b']);
  assert.equal(store.get('chat-1')?.status, 'completed');
});

test('a denied, edited or inconclusive recheck cannot release the next batch', async () => {
  for (const mode of ['denied', 'edited', 'no-receipt', 'failed', 'cached']) {
    const { store, resume, calls, grants } = setup({
      answers: [request => answered(request, {
        decisions: { s2: mode === 'denied' ? 'rejected' : 'approved' },
        ...(mode === 'edited' ? { edits: { s2: { title: 'changed probe' } } } : {}),
      })],
      outcomeFor: mode === 'cached' ? () => ({
        output: { type: 'json', value: { exitCode: 0, replayedCompletedResult: true } }, isError: false, preview: 'cached',
      }) : mode === 'failed' ? () => execOutcome(1) : () => ({
        output: { type: 'text', value: 'ok' }, isError: false, preview: 'ok',
      }),
      resolveSession: async host => ({ sessionId: host }),
    });
    seedInterruptedPlan(store);
    const original = store.get('chat-1')!;
    store.set({ ...original, steps: interruptedPlan({
      hosts: ['a', 'b'], statusReason: 'probe failed', recovery: { kind: 'verify', batch: 0 },
      rollout: { strategy: 'batch', batchSize: 1, healthCheck: { kind: 'command', command: 'probe' }, onFailure: 'pause' },
    }) });
    const before = store.get('chat-1');
    await resume({}, { toolCallId: 'check' });
    assert.equal(store.get('chat-1'), before, mode);
    assert.deepEqual(calls.map(call => call.args.command), ['denied', 'edited'].includes(mode) ? [] : ['probe']);
    assert.equal(grants.size, 0);
  }
});

test('three-step repair preserves completed work, confirms the edit and unblocks dependencies', async () => {
  const approve = (request: InteractionRequest) => answered(request, {
    decisions: Object.fromEntries(request.steps!.map(step => [step.id, 'approved'])),
  });
  const { store, execute, resume, calls, requests } = setup({
    answers: [approve, request => answered(request, {
      edits: { s2: { invocation: { capabilityId: 'terminal.execute', args: { command: 'fixed' } } } },
      decisions: { s2: 'edited', s3: 'approved' },
    }), approve],
    outcomeFor: call => execOutcome(call.args.command === 'bad' ? 1 : 0),
  });
  await execute({ goal: 'repair', steps: ['prepare', 'bad', 'verify'].map((command, index) => ({
    id: `s${index + 1}`, title: command, dependsOn: index ? [`s${index}`] : [],
    invocation: { capabilityId: 'terminal.execute', args: { command } },
    rollout: { strategy: 'all', onFailure: 'pause' },
  })) }, { toolCallId: 'first' });
  assert.deepEqual(store.get('chat-1')?.steps.map(step => step.status), ['done', 'failed', 'skipped']);
  await resume({}, { toolCallId: 'resume' });
  assert.deepEqual(requests[1].steps?.map(step => step.id), ['s2', 's3']);
  assert.equal(requests[2].steps?.[0].invocation?.args?.command, 'fixed');
  assert.equal(store.get('chat-1')?.revisions?.[0].version, 2);
  assert.deepEqual(calls.map(call => call.args.command), ['prepare', 'bad', 'fixed', 'verify']);
  assert.equal(new Set(calls.map(call => call.toolCallId)).size, 4);
  assert.equal(store.get('chat-1')?.status, 'completed');
});

test('plan_resume re-arms known failures through a fresh approval and never re-runs done steps', async () => {
  const { store, grants, requests, calls, resume } = setup();
  seedInterruptedPlan(store);
  store.setStepStatus('plan_boot', 's2', 'failed', 'session not acquired');

  const result = await resume({}, { toolCallId: 'call-r1', messages: [] });

  // A fresh approval card was raised — the pre-restart approval does not carry over.
  assert.equal(requests.length, 1);
  assert.equal(requests[0].kind, 'plan-approval');
  assert.equal(requests[0].planId, 'plan_boot');
  assert.match(result, /1 approved, 1 already done/);
  assert.match(result, /completed: 1 step\(s\) executed successfully/);

  // Only the failed step ran; the done step was never re-executed.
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
  store.setStepStatus('plan_boot', 's2', 'failed', 'session not acquired');

  await resume({}, { toolCallId: 'call-r2' });

  assert.equal(calls.length, 0);
  assert.equal(store.get('chat-1')?.status, 'aborted');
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

test('the declaration offers plan_resume with an optional scoped repair', () => {
  const declaration = planResumeDeclaration();
  assert.equal(declaration.name, PLAN_RESUME_TOOL_NAME);
  assert.equal(PLAN_RESUME_TOOL_NAME, 'plan_resume');
  const schema = declaration.inputSchema as { properties: Record<string, unknown>; additionalProperties: boolean };
  assert.deepEqual(Object.keys(schema.properties), ['repair']);
  assert.equal(schema.additionalProperties, false);
  assert.match(declaration.description ?? '', /re-enters user approval/);
});

// --- fleet targets and rollout policies ------------------------------------------------

const WEB_TIER: FleetTarget[] = [
  { hostId: 'id-1', hostname: '10.0.0.1', groupPath: 'prod/web', label: 'web-01' },
  { hostId: 'id-2', hostname: '10.0.0.2', groupPath: 'prod/web', label: 'web-02' },
  { hostId: 'id-3', hostname: '10.0.0.3', groupPath: 'prod/web', label: 'web-03' },
];

/** Registers a group resolver for one test and clears it afterwards. */
function withGroup(targets: FleetTarget[], run: () => Promise<void>): Promise<void> {
  setFleetTargetResolver(group => (group === 'prod/web' ? targets : []));
  return run().finally(() => _resetFleetTargetResolverForTests());
}

test('validatePlanInput rejects a malformed rollout policy', () => {
  const errors = validatePlanInput({
    goal: 'g',
    steps: [{
      id: 's1',
      title: 't',
      invocation: { capabilityId: 'terminal.execute', args: {} },
      rollout: { strategy: 'batch', onFailure: 'pause' },
    }],
  });
  assert.equal(errors.length, 1);
  assert.match(errors[0], /rollout\.batchSize must be an integer between 1 and 64/);
});

test('validatePlanInput rejects an empty group path', () => {
  const errors = validatePlanInput({
    goal: 'g',
    steps: [{
      id: 's1',
      title: 't',
      group: '   ',
      invocation: { capabilityId: 'terminal.execute', args: {} },
    }],
  });
  assert.match(errors.join('\n'), /group must be a non-empty group path/);
});

test('a group is frozen into an explicit host list at proposal time', async () => {
  await withGroup(WEB_TIER, async () => {
    const { store, requests, calls, execute } = setup();

    const result = await execute({
      goal: 'Upgrade nginx across prod/web',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'apt-get install -y nginx=1.25' } },
        rollout: { strategy: 'batch', batchSize: 2, canaryHosts: ['id-1'], onFailure: 'pause' },
      }],
    }, { toolCallId: 'call-g1' });

    assert.match(result, /completed/);
    const step = store.get('chat-1')!.steps[0];
    assert.deepEqual(step.hosts, ['id-1', 'id-2', 'id-3']);
    assert.equal(step.group, 'prod/web');
    // The card names the machines, not the group.
    assert.deepEqual(requests[0].steps?.[0].hosts, ['id-1', 'id-2', 'id-3']);
    assert.deepEqual(requests[0].steps?.[0].hostLabels, { 'id-1': 'web-01', 'id-2': 'web-02', 'id-3': 'web-03' });
    assert.deepEqual(requests[0].steps?.[0].rollout?.canaryHosts, ['id-1']);
    assert.match(requests[0].steps?.[0].rollout?.summary ?? '', /3 host\(s\) · canary web-01 · 2 batch\(es\) of <=2/);
    // The scheduler ran the invocation once per host.
    assert.equal(calls.length, 3);
  });
});

test('a group that resolves to nothing is reported before any card is raised', async () => {
  await withGroup([], async () => {
    const { requests, execute } = setup();

    const result = await execute({
      goal: 'Upgrade nginx',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'true' } },
      }],
    }, { toolCallId: 'call-g2' });

    assert.match(result, /Plan not created/);
    assert.match(result, /group "prod\/web" resolves to no hosts/);
    assert.equal(requests.length, 0);
  });
});

test('a canary outside the resolved host list is rejected, not silently dropped', async () => {
  await withGroup(WEB_TIER, async () => {
    const { requests, execute } = setup();

    const result = await execute({
      goal: 'Upgrade nginx',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'true' } },
        rollout: { strategy: 'batch', batchSize: 2, canaryHosts: ['id-9'], onFailure: 'pause' },
      }],
    }, { toolCallId: 'call-g3' });

    assert.match(result, /canary host "id-9" is not one of the step's hosts/);
    assert.equal(requests.length, 0);
  });
});

test('a health-check command is granted per host alongside the step command', async () => {
  await withGroup(WEB_TIER, async () => {
    const { store, grants, execute } = setup();

    await execute({
      goal: 'Upgrade nginx',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
        rollout: {
          strategy: 'batch',
          batchSize: 2,
          healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
          onFailure: 'pause',
        },
      }],
    }, { toolCallId: 'call-g4' });

    const planId = store.get('chat-1')!.id;
    const probeFor = async (host: string) => ({
      planId,
      stepId: 's1',
      invocationHash: await invocationHash({
        capabilityId: 'terminal.execute',
        args: { command: 'curl -sf localhost/health' },
        host,
      }),
    });
    // 3 hosts x (the command + the probe the card showed).
    assert.equal(grants.size, 6);
    for (const host of ['id-1', 'id-2', 'id-3']) {
      assert.equal(grants.has(await probeFor(host)), true, host);
    }
    // A machine the user never saw gets no grant for the same probe.
    assert.equal(grants.has(await probeFor('id-9')), false);
  });
});

test('a rollback rollout reaches the model as an instruction to propose the inverse plan', async () => {
  await withGroup(WEB_TIER, async () => {
    const { store, calls, execute } = setup({
      outcomeFor: call => (call.args.sessionId === 'id-3' ? execOutcome(1) : execOutcome(0)),
      resolveSession: async host => ({ sessionId: host }),
    });

    const result = await execute({
      goal: 'Upgrade nginx',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
        rollout: { strategy: 'batch', batchSize: 2, onFailure: 'rollback' },
      }],
    }, { toolCallId: 'call-g5' });

    assert.equal(store.get('chat-1')!.status, 'rolling_back');
    // Batch 0 (id-1, id-2) ran; batch 1 stopped at the first failure.
    assert.deepEqual(calls.map(call => call.args.sessionId), ['id-1', 'id-2', 'id-3']);
    assert.match(result, /halted for rollback at step s1/);
    assert.match(result, /already ran on: id-1, id-2, id-3/);
    assert.match(result, /Rollback is a plan YOU propose/);
  });
});

test('plan_resume refuses a plan that halted for rollback', async () => {
  const { store, resume, requests } = setup();
  store.set({
    id: 'plan-rb',
    chatSessionId: 'chat-1',
    goal: 'Upgrade nginx',
    steps: [{
      id: 's1',
      title: 'Upgrade nginx',
      hosts: ['id-1'],
      status: 'failed',
      statusReason: 'Command exited with code 1.',
      dependsOn: [],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
    }],
    status: 'rolling_back',
    createdAt: 1,
    updatedAt: 1,
  });

  const result = await resume({}, { toolCallId: 'call-rb' });

  assert.match(result, /resuming it would re-run the change that failed/);
  assert.match(result, /call plan_propose with the inverse operations/);
  assert.equal(requests.length, 0);
  assert.equal(store.get('chat-1')!.status, 'rolling_back');
});

// --- the live rollout the fleet capabilities drive --------------------------

test('an approved rollout is registered in the fleet registry and closed out', async () => {
  await withGroup(WEB_TIER, async () => {
    const rollouts = makeRegistry();
    const { execute } = setup({
      rollouts,
      resolveSession: async host => ({ sessionId: host }),
    });

    const result = await execute({
      goal: 'Upgrade nginx on prod/web',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
        rollout: {
          strategy: 'batch',
          batchSize: 2,
          canaryHosts: ['id-1'],
          healthCheck: { kind: 'exit-code' },
          onFailure: 'pause',
        },
      }],
    }, { toolCallId: 'call-reg1' });

    assert.match(result, /completed/);
    const [run] = rollouts.history();
    assert.equal(run.title, 'Upgrade nginx on prod/web');
    assert.equal(run.chatSessionId, 'chat-1');
    assert.equal(run.groupPath, 'prod/web');
    assert.equal(run.status, 'completed');
    assert.deepEqual(run.hosts.map(host => host.label), ['web-01', 'web-02', 'web-03']);
    assert.deepEqual(run.hosts.map(host => host.stepId), ['s1', 's1', 's1']);
    assert.deepEqual(run.hosts.map(host => host.status), ['succeeded', 'succeeded', 'succeeded']);

    const snapshot = rollouts.list()[0];
    assert.equal(snapshot.live, false, 'the scheduler is gone, so nothing is left to control');
    // Canary first, then the rest — the gate ran once, between the two.
    assert.deepEqual(
      snapshot.gates.map(gate => ({ batch: gate.batch, kind: gate.kind, passed: gate.passed })),
      [{ batch: 0, kind: 'exit-code', passed: true }],
    );
  });
});

test('a plan-driven rollout writes its audit trail as it walks the batches', async () => {
  await withGroup(WEB_TIER, async () => {
    const entries: AuditEntry[] = [];
    const rollouts = makeRegistry(recordingSink(entries));
    const { execute } = setup({
      rollouts,
      resolveSession: async host => ({ sessionId: host }),
    });

    const result = await execute({
      goal: 'Upgrade nginx on prod/web',
      steps: [{
        id: 's1',
        title: 'Upgrade nginx',
        group: 'prod/web',
        invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
        rollout: {
          strategy: 'batch',
          batchSize: 2,
          canaryHosts: ['id-1'],
          healthCheck: { kind: 'exit-code' },
          onFailure: 'pause',
        },
      }],
    }, { toolCallId: 'call-audit1' });

    assert.match(result, /completed/);
    assert.ok(
      entries.every(entry => entry.chatSessionId === 'chat-1'),
      'the rollout is audited under the chat that owns it',
    );
    const records = entries.map(entry => entry.input);
    assert.ok(records.every(record => record.kind === 'rollout'));
    assert.ok(records.every(record => record.groupPath === 'prod/web'));
    assert.equal(records[0].status, 'started');
    assert.equal(records[records.length - 1].status, 'completed');
    assert.match(records[records.length - 1].message!, /3 of 3 host\(s\) succeeded/);

    const started = records.filter(record => record.status === 'host-start');
    assert.deepEqual(started.map(record => record.target?.hostId).sort(), ['id-1', 'id-2', 'id-3']);
    assert.deepEqual(started.map(record => record.batch).sort(), [0, 1, 1]);
    assert.match(started[0].message!, /as the canary/);
    assert.deepEqual(
      records.filter(record => record.status === 'gate-passed').map(record => record.batch),
      [0],
      'the gate between the canary and the rest is the only one this rollout walked',
    );
    assert.equal(records.filter(record => record.status === 'host-end').length, 3);
    assert.ok(records.every(record => record.rolloutId === rollouts.history()[0].runId));
  });
});

test('a plan that names no host is not registered as a fleet rollout', async () => {
  const rollouts = makeRegistry();
  const { execute } = setup({ rollouts });

  const result = await execute({
    goal: 'Read a file on the open terminal',
    steps: [{
      id: 's1',
      title: 'Read it',
      invocation: { capabilityId: 'terminal.execute', args: { command: 'cat /etc/hosts' } },
    }],
  }, { toolCallId: 'call-reg2' });

  assert.match(result, /completed/);
  assert.deepEqual(rollouts.history(), []);
});

const BATCHED_WEB_PLAN: PlanProposeInput = {
  goal: 'Upgrade nginx on prod/web',
  steps: [{
    id: 's1',
    title: 'Upgrade nginx',
    group: 'prod/web',
    invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
    rollout: { strategy: 'batch', batchSize: 1, onFailure: 'pause' },
  }],
};

test('a pause raised from outside the turn holds the rollout at the next batch', async () => {
  await withGroup(WEB_TIER, async () => {
    const rollouts = makeRegistry();
    let paused = false;
    const { execute } = setup({
      rollouts,
      resolveSession: async host => ({ sessionId: host }),
      outcomeFor: () => {
        // What the fleet capability does, from another chat session, mid-rollout.
        if (!paused) {
          paused = true;
          rollouts.pause(rollouts.list()[0].runId);
        }
        return execOutcome(0);
      },
    });

    const pending = execute(BATCHED_WEB_PLAN, { toolCallId: 'call-reg3' });
    await new Promise(resolve => setTimeout(resolve, 25));

    const runId = rollouts.list()[0].runId;
    assert.equal(rollouts.snapshot(runId)!.phase, 'paused');
    assert.deepEqual(
      rollouts.snapshot(runId)!.hosts.map(host => host.status),
      ['succeeded', 'pending', 'pending'],
      'the first machine ran; the rest wait at the batch boundary',
    );

    rollouts.resume(runId);
    const result = await pending;
    assert.match(result, /completed/);
    assert.deepEqual(
      rollouts.history()[0].hosts.map(host => host.status),
      ['succeeded', 'succeeded', 'succeeded'],
    );
  });
});

test('an abort raised from outside the turn stops the rollout and closes it out', async () => {
  await withGroup(WEB_TIER, async () => {
    const rollouts = makeRegistry();
    let aborted = false;
    const { execute, events } = setup({
      rollouts,
      resolveSession: async host => ({ sessionId: host }),
      outcomeFor: () => {
        if (!aborted) {
          aborted = true;
          rollouts.abort(rollouts.list()[0].runId, 'The user stopped the rollout.');
        }
        return execOutcome(0);
      },
    });

    const result = await execute(BATCHED_WEB_PLAN, { toolCallId: 'call-reg4' });

    assert.match(result, /was aborted/);
    assert.equal(events.filter(e => e.type === 'plan_update').at(-1)?.status, 'stopped');
    const run = rollouts.history()[0];
    assert.equal(run.status, 'aborted');
    assert.deepEqual(run.hosts.map(host => host.status), ['succeeded', 'pending', 'pending']);
    assert.equal(rollouts.pause(run.runId).ok, false, 'a finished rollout is not controllable');
  });
});

test('a rollout that halted for rollback is closed out as rolling_back', async () => {
  const rollouts = makeRegistry();
  const { execute, events } = setup({ rollouts, outcomeFor: () => execOutcome(1) });

  const result = await execute({
    goal: 'Upgrade nginx',
    steps: [{
      id: 's1',
      title: 'Upgrade nginx',
      hosts: ['id-1'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'upgrade' } },
      rollout: { strategy: 'all', onFailure: 'rollback' },
    }],
  }, { toolCallId: 'call-reg5' });

  assert.match(result, /halted for rollback/);
  assert.equal(events.filter(e => e.type === 'plan_update').at(-1)?.status, 'failed');
  assert.equal(rollouts.history()[0].status, 'rolling_back');
  assert.equal(rollouts.list()[0].live, false);
});

test('a new plan can be proposed after ending the old one, without carrying its approval', async () => {
  const { store, requests, execute } = setup();
  store.set({ id: 'plan_old', chatSessionId: 'chat-1', goal: 'old', steps: interruptedPlan(), status: 'aborted', createdAt: 1, updatedAt: 1 });
  await execute(TWO_STEP_PLAN, { toolCallId: 'replacement' });
  assert.equal(requests.length, 1);
  assert.notEqual(store.get('chat-1')?.id, 'plan_old');
});

const repair = { planId: 'plan_boot', version: 1, stepId: 's2', command: 'fixed', reason: 'Correct the failed argument' };

test('a scoped repair previews the previous command and keeps the completed dependency out of approval', async () => {
  const { store, resume, calls, requests } = setup({ outcomeFor: () => execOutcome(0) });
  seedInterruptedPlan(store);
  store.setStepStatus('plan_boot', 's2', 'failed', 'exit 2');
  await resume({ repair }, { toolCallId: 'repair' });
  assert.deepEqual(calls.map(call => call.args.command), ['fixed']);
  assert.deepEqual(requests[0].steps?.map(step => step.id), ['s2']);
  assert.equal(requests[0].revision?.version, 2);
  assert.equal(requests[0].revision?.changes[0].before, 'systemctl restart nginx');
  assert.equal(store.get('chat-1')?.revisions?.[0].changes[0].after, 'fixed');
  assert.equal(store.get('chat-1')?.steps[0].status, 'done');
});

test('an invalid repair never silently falls back to retrying the original command', async () => {
  for (const patch of [{ stepId: 's1' }, { version: 9 }, { planId: 'old' }, { command: ' ' },
    { command: 'systemctl restart nginx' }, { hosts: ['another'] }, { reason: '' }]) {
    const { store, resume, calls, requests } = setup();
    seedInterruptedPlan(store);
    store.setStepStatus('plan_boot', 's2', 'failed', 'exit 2');
    const before = store.get('chat-1');
    await resume({ repair: { ...repair, ...patch } }, { toolCallId: 'invalid' });
    assert.equal(store.get('chat-1'), before);
    assert.equal(requests.length + calls.length, 0);
  }
});

test('an unknown outcome cannot be revised; denial of a repair leaves the original paused', async () => {
  const { store, resume, calls, requests, grants } = setup({ answers: [r => answered(r, { decisions: { s2: 'rejected' } })] });
  seedInterruptedPlan(store);
  await resume({ repair }, { toolCallId: 'unsafe' });
  assert.equal(requests.length, 0);
  store.setStepStatus('plan_boot', 's2', 'failed', 'exit 2');
  const before = store.get('chat-1');
  await resume({ repair }, { toolCallId: 'denied' });
  assert.equal(requests.length, 1);
  assert.equal(store.get('chat-1'), before);
  assert.equal(calls.length + grants.size, 0);
});

test('a postcondition is visible, ordered before dependents and never replays a successful write', async () => {
  const approve = (r: InteractionRequest) => answered(r, { decisions: Object.fromEntries(r.steps!.map(step => [step.id, 'approved'])) });
  let probe = 0;
  const { execute, resume, requests, calls, store } = setup({ answers: [approve, approve, approve],
    outcomeFor: call => execOutcome(call.args.command === 'check' && !probe++ ? 1 : 0) });
  const result = await execute({ goal: 'verified', steps: [
    { id: 'a', title: 'change', hosts: ['h'], invocation: { capabilityId: 'terminal.execute', args: { command: 'change' } }, verifyCommand: 'check' },
    { id: 'b', title: 'next', hosts: ['h'], dependsOn: ['a'], invocation: { capabilityId: 'terminal.execute', args: { command: 'next' } } },
  ] }, { toolCallId: 'initial' });
  assert.match(result, /NOT VERIFIED: a/);
  assert.equal(requests[0].steps?.[1].verifyAfter, 'a');
  assert.deepEqual(requests[0].steps?.[2].dependsOn, ['a:verify']);
  assert.deepEqual(store.get('chat-1')?.steps.map(s => s.status), ['done', 'failed', 'skipped']);
  const follow = await resume({}, { toolCallId: 'check-again' });
  assert.match(follow, /Verification passed/);
  assert.deepEqual(requests[1].steps?.map(s => s.id), ['a:verify']);
  assert.deepEqual(calls.map(call => call.args.command), ['change', 'check', 'check']);
  await resume({}, { toolCallId: 'next' });
  assert.deepEqual(requests[2].steps?.map(s => s.id), ['b']);
  assert.deepEqual(calls.map(call => call.args.command), ['change', 'check', 'check', 'next']);
});

test('a postcondition without a fresh receipt never counts as verified', async () => {
  for (const cached of [true, false]) {
    const { execute, store } = setup({ outcomeFor: call => call.args.command === 'change' ? execOutcome(0) : {
      output: { type: 'json', value: cached ? { replayedCompletedResult: true, exitCode: 0 } : {} }, preview: 'ok', isError: false,
    } });
    const result = await execute({ goal: 'verify', steps: [{ id: 'a', title: 'change', hosts: ['h'],
      invocation: { capabilityId: 'terminal.execute', args: { command: 'change' } }, verifyCommand: 'check' }] }, { toolCallId: 'v' });
    assert.match(result, /NOT VERIFIED/);
    assert.equal(store.get('chat-1')?.steps[1].recovery?.kind, 'unknown');
  }
});

test('after a failed final verification, a fresh successful probe completes without changing the host again', async () => {
  const approve = (r: InteractionRequest) => answered(r, { decisions: Object.fromEntries(r.steps!.map(s => [s.id, 'approved'])) });
  let count = 0;
  const { execute, resume, calls, store } = setup({ answers: [approve, approve], outcomeFor: () => execOutcome(++count === 2 ? 1 : 0) });
  await execute({ goal: 'demo', steps: [{ id: 'a', title: 'a', hosts: ['h'], verifyCommand: 'check',
    invocation: { capabilityId: 'terminal.execute', args: { command: 'change' } } }] }, { toolCallId: 'demo' });
  await resume({}, { toolCallId: 'verify' });
  assert.equal(store.get('chat-1')?.status, 'completed');
  assert.deepEqual(calls.map(c => c.args.command), ['change', 'check', 'check']);
});

test('rejecting a required verification cannot execute the change alone', async () => {
  const { execute, calls } = setup({ answers: [r => answered(r, { decisions: { a: 'approved', 'a:verify': 'rejected' } })] });
  await execute({ goal: 'demo', steps: [{ id: 'a', title: 'a', hosts: ['h'], verifyCommand: 'check',
    invocation: { capabilityId: 'terminal.execute', args: { command: 'change' } } }] }, { toolCallId: 'demo' });
  assert.equal(calls.length, 0);
});

test('a delayed repair response cannot change a newer snapshot or spend the prior grant', async () => {
  const { store, resume, calls, grants } = setup({ answers: [r => {
    store.setStepStatus('plan_boot', 's2', 'failed', 'new evidence');
    return answered(r, { decisions: { s2: 'approved' } });
  }] });
  seedInterruptedPlan(store);
  store.setStepStatus('plan_boot', 's2', 'failed', 'exit 1');
  await resume({ repair }, { toolCallId: 'late' });
  assert.equal(store.get('chat-1')?.steps[1].statusReason, 'new evidence');
  assert.equal(calls.length + grants.size, 0);
});
