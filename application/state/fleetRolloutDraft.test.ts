import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFleetRolloutPlan,
  FLEET_ROLLOUT_CAPABILITY_ID,
  FLEET_ROLLOUT_STEP_ID,
  type FleetRolloutDraft,
} from './fleetRolloutDraft';
import { stepInvocations } from '../../infrastructure/ai/harness/policy/planStore';
import { toPlanStepViews } from '../../infrastructure/ai/harness/policy/planApproval';
import { planRolloutBatches } from '../../infrastructure/ai/harness/orchestration/rollout';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';

const TARGETS: FleetTarget[] = [
  { hostId: 'h1', hostname: '10.0.0.11', label: 'web-01', groupPath: 'prod/web' },
  { hostId: 'h2', hostname: '10.0.0.12', label: 'web-02', groupPath: 'prod/web' },
  { hostId: 'h3', hostname: '10.0.0.13', label: 'web-03', groupPath: 'prod/web/canary' },
];

/**
 * A draft as the panel composes it: a rule, and the machines that rule
 * resolved to when the release was composed.
 */
function draft(overrides: Partial<FleetRolloutDraft> = {}): FleetRolloutDraft {
  return {
    goal: 'Upgrade nginx to 1.25',
    selector: { kind: 'group', groupPath: 'prod/web' },
    hostIds: ['h1', 'h2', 'h3'],
    command: 'apt-get install -y nginx=1.25.*',
    strategy: 'batch',
    batchSize: 2,
    canaryHostIds: ['h1'],
    healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
    onFailure: 'pause',
    ...overrides,
  };
}

function build(overrides: Partial<FleetRolloutDraft> = {}, targets: readonly FleetTarget[] = TARGETS) {
  return buildFleetRolloutPlan(draft(overrides), {
    chatSessionId: 'chat-1',
    targets,
    planId: 'plan_fixed',
    now: () => 1000,
  });
}

test('a composed rollout becomes the one-step plan the agent would have proposed', () => {
  const result = build();
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const { plan } = result;
  assert.equal(plan.id, 'plan_fixed');
  assert.equal(plan.chatSessionId, 'chat-1');
  assert.equal(plan.goal, 'Upgrade nginx to 1.25');
  assert.equal(plan.status, 'awaiting_approval');
  assert.equal(plan.createdAt, 1000);
  assert.equal(plan.steps.length, 1);

  const [step] = plan.steps;
  assert.equal(step.id, FLEET_ROLLOUT_STEP_ID);
  assert.equal(step.status, 'pending');
  assert.equal(step.group, 'prod/web');
  assert.deepEqual(step.dependsOn, []);
  assert.deepEqual(step.invocation, {
    capabilityId: FLEET_ROLLOUT_CAPABILITY_ID,
    args: { command: 'apt-get install -y nginx=1.25.*' },
  });
  // The group is frozen into an explicit host list, with names for the card.
  assert.deepEqual(step.hosts, ['h1', 'h2', 'h3']);
  assert.deepEqual(step.hostLabels, { h1: 'web-01', h2: 'web-02', h3: 'web-03' });
  assert.deepEqual(step.rollout, {
    strategy: 'batch',
    batchSize: 2,
    canaryHosts: ['h1'],
    healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
    onFailure: 'pause',
  });
});

test('the composed plan is the same object the approval card renders', () => {
  const result = build();
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const [view] = toPlanStepViews(result.plan);
  assert.deepEqual(view.hosts, ['h1', 'h2', 'h3']);
  assert.equal(view.group, 'prod/web');
  assert.equal(view.rollout?.strategy, 'batch');
  assert.deepEqual(view.rollout?.canaryHosts, ['h1']);
  // The card's one-line summary is derived, so the panel does not compose it.
  assert.match(view.rollout!.summary!, /3 host\(s\)/);
  assert.match(view.rollout!.summary!, /canary web-01/);
  assert.match(view.rollout!.summary!, /gate between batches: command/);
  assert.match(view.rollout!.summary!, /on failure: pause/);
});

test('every host gets its own frozen invocation, so a grant cannot travel', () => {
  const result = build();
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const invocations = stepInvocations(result.plan.steps[0]);
  // The rollout command and its health probe, each bound to each machine.
  assert.equal(invocations.length, 6);
  assert.deepEqual(invocations.map(call => call.host), ['h1', 'h2', 'h3', 'h1', 'h2', 'h3']);
  assert.deepEqual(
    invocations.slice(0, 3).map(call => call.args),
    Array(3).fill({ command: 'apt-get install -y nginx=1.25.*' }),
  );
  assert.deepEqual(
    invocations.slice(3).map(call => call.args),
    Array(3).fill({ command: 'curl -sf localhost/health' }),
  );
});

test('the batch layout the panel promises is the one the scheduler walks', () => {
  const result = build();
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const batches = planRolloutBatches(result.plan.steps[0].hosts, result.plan.steps[0].rollout!);
  assert.deepEqual(batches.map(batch => ({ hosts: batch.hosts, canary: batch.canary })), [
    { hosts: ['h1'], canary: true },
    { hosts: ['h2', 'h3'], canary: false },
  ]);
});

test('a draft missing its goal, target or command says which', () => {
  const result = build({ goal: '  ', hostIds: [], command: '' });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors.map(error => error.code), [
    'goal-required',
    'target-required',
    'command-required',
  ]);
});

test('a target that resolves to nothing is refused before a plan exists', () => {
  const result = build({}, []);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors, [{ code: 'target-empty' }]);
});

test('a canary outside the target is refused — it would silently never run', () => {
  const result = build({ canaryHostIds: ['h9'] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /canary host "h9" is not one of the step's hosts/);
});

test('batching without a batch size is refused', () => {
  const result = build({ batchSize: undefined });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /batchSize must be an integer/);
});

test('a command gate without a probe command is refused', () => {
  const result = build({ healthCheck: { kind: 'command' } });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /healthCheck\.command is required/);
});

test('"all at once" freezes no batch size, canary or gate the scheduler would ignore', () => {
  const result = build({
    strategy: 'all',
    batchSize: 4,
    canaryHostIds: ['h1'],
    healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  // One batch has no boundaries: a canary would never be released alone and a
  // gate would never run, so the card must not claim otherwise.
  assert.deepEqual(result.plan.steps[0].rollout, { strategy: 'all', onFailure: 'pause' });
  assert.equal(planRolloutBatches(result.plan.steps[0].hosts, result.plan.steps[0].rollout!).length, 1);

  const [view] = toPlanStepViews(result.plan);
  assert.match(view.rollout!.summary!, /all at once/);
  assert.ok(!view.rollout!.summary!.includes('canary'));
  assert.ok(!view.rollout!.summary!.includes('gate'));
});

test('the goal is trimmed into both the plan and its single step title', () => {
  const result = build({ goal: '  Rotate the CA bundle  ' });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.goal, 'Rotate the CA bundle');
  assert.equal(result.plan.steps[0].title, 'Rotate the CA bundle');
});

test('only a group target names a group on the step', () => {
  // The step's group is a rule that can be expanded, so it is only set when
  // the rule IS the group. A cluster, a tag set or a hand-picked list names its
  // machines and nothing else.
  const cluster = build({ selector: { kind: 'cluster', clusterId: 'c1' } });
  assert.equal(cluster.ok, true);
  if (cluster.ok) assert.equal(cluster.plan.steps[0].group, undefined);

  const tags = build({ selector: { kind: 'tags', all: ['edge'] } });
  assert.equal(tags.ok, true);
  if (tags.ok) assert.equal(tags.plan.steps[0].group, undefined);

  const picked = build({ selector: { kind: 'hosts', hostIds: ['h1', 'h2', 'h3'] } });
  assert.equal(picked.ok, true);
  if (picked.ok) assert.equal(picked.plan.steps[0].group, undefined);
});

test('a group with machines taken out of it does not name the group either', () => {
  // The excluded machines are in the frozen list, not in the rule. Putting the
  // group on the step would be a rule that adds them back.
  const result = build({
    selector: { kind: 'minus', base: { kind: 'group', groupPath: 'prod/web' }, exceptHostIds: ['h3'] },
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.steps[0].group, undefined);
  assert.deepEqual(result.plan.steps[0].hosts, ['h1', 'h2', 'h3']);
});

test('a draft with no rule at all still names its machines', () => {
  const result = build({ selector: undefined });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.deepEqual(result.plan.steps[0].hosts, ['h1', 'h2', 'h3']);
  assert.equal(result.plan.steps[0].group, undefined);
});
