import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildFleetRolloutPlan,
  summarizeFleetDraft,
  summarizeFleetStep,
  validateFleetDraft,
  type FleetRolloutDraft,
} from './fleetRolloutDraft';
import { newFleetStepDraft, type FleetStepDraft } from '../../domain/fleetPipeline';
import { stepInvocations } from '../../infrastructure/ai/harness/policy/planStore';
import { toPlanStepViews } from '../../infrastructure/ai/harness/policy/planApproval';
import { planRolloutBatches } from '../../infrastructure/ai/harness/orchestration/rollout';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';

const TARGETS: FleetTarget[] = [
  { hostId: 'h1', hostname: '10.0.0.11', label: 'web-01', groupPath: 'prod/web' },
  { hostId: 'h2', hostname: '10.0.0.12', label: 'web-02', groupPath: 'prod/web' },
  { hostId: 'h3', hostname: '10.0.0.13', label: 'web-03', groupPath: 'prod/web/canary' },
];

/** One command step, as the composer holds it. */
function step(overrides: Partial<FleetStepDraft> = {}): FleetStepDraft {
  return newFleetStepDraft({
    id: 's1',
    title: 'Upgrade nginx to 1.25',
    command: 'apt-get install -y nginx=1.25.*',
    ...overrides,
  });
}

/**
 * A draft as the panel composes it: a rule, the machines that rule resolved to
 * when the release was composed, and the steps of the release.
 */
function draft(overrides: Partial<FleetRolloutDraft> = {}): FleetRolloutDraft {
  return {
    goal: 'Upgrade nginx to 1.25',
    selector: { kind: 'group', groupPath: 'prod/web' },
    hostIds: ['h1', 'h2', 'h3'],
    steps: [step({
      batchSize: 2,
      canaryHostIds: ['h1'],
      gateKind: 'command',
      gateCommand: 'curl -sf localhost/health',
    })],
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

  const [frozen] = plan.steps;
  assert.equal(frozen.id, 's1');
  assert.equal(frozen.status, 'pending');
  assert.equal(frozen.group, 'prod/web');
  assert.deepEqual(frozen.dependsOn, []);
  assert.deepEqual(frozen.invocation, {
    capabilityId: 'terminal.execute',
    args: { command: 'apt-get install -y nginx=1.25.*' },
  });
  // The group is frozen into an explicit host list, with names for the card.
  assert.deepEqual(frozen.hosts, ['h1', 'h2', 'h3']);
  assert.deepEqual(frozen.hostLabels, { h1: 'web-01', h2: 'web-02', h3: 'web-03' });
  assert.deepEqual(frozen.rollout, {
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

test('a draft missing its goal or target says which', () => {
  const result = build({ goal: '  ', hostIds: [] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors.map(error => error.code), [
    'goal-required',
    'target-required',
  ]);
});

test('a step without a command is refused as a broken pipeline', () => {
  const result = build({ steps: [step({ command: '' })] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors, [{
    code: 'pipeline-invalid',
    errors: [{ code: 'command-required', stepId: 's1' }],
  }]);
});

test('a release with no steps at all is refused', () => {
  const result = build({ steps: [] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors, [{
    code: 'pipeline-invalid',
    errors: [{ code: 'no-steps' }],
  }]);
});

test('a target that resolves to nothing is refused before a plan exists', () => {
  const result = build({}, []);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors, [{ code: 'target-empty' }]);
});

test('a canary outside the target is refused — it would silently never run', () => {
  const result = build({ steps: [step({ canaryHostIds: ['h9'] })] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /canary host "h9" is not one of the step's hosts/);
});

test('batching without a batch size is refused', () => {
  const result = build({ steps: [step({ batchSize: undefined as unknown as number })] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /batchSize must be an integer/);
});

test('a command gate without a probe command is refused', () => {
  const result = build({ steps: [step({ gateKind: 'command', gateCommand: '' })] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /healthCheck\.command is required/);
});

test('"all at once" freezes no batch size, canary or gate the scheduler would ignore', () => {
  const result = build({
    steps: [step({
      strategy: 'all',
      batchSize: 4,
      canaryHostIds: ['h1'],
      gateKind: 'command',
      gateCommand: 'curl -sf localhost/health',
    })],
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

test('the goal is trimmed into the plan, and the step keeps its own title', () => {
  const result = build({ goal: '  Rotate the CA bundle  ' });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.plan.goal, 'Rotate the CA bundle');
  assert.equal(result.plan.steps[0].title, 'Upgrade nginx to 1.25');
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

test('a pipeline of three steps becomes a plan of three steps', () => {
  const result = build({
    steps: [
      step({ id: 's1', title: 'Stop nginx', command: 'systemctl stop nginx' }),
      step({ id: 's2', title: 'Upgrade nginx', command: 'apt-get install -y nginx=1.25.*' }),
      step({ id: 's3', title: 'Sync the config', kind: 'upload', command: '', upload: {
        localPath: '/tmp/nginx.conf',
        remotePath: '/etc/nginx/nginx.conf',
        mode: '644',
      } }),
    ],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.plan.steps.map(entry => entry.id), ['s1', 's2', 's3']);
  assert.deepEqual(result.plan.steps.map(entry => entry.title), [
    'Stop nginx',
    'Upgrade nginx',
    'Sync the config',
  ]);
  assert.deepEqual(result.plan.steps.map(entry => entry.invocation?.capabilityId), [
    'terminal.execute',
    'terminal.execute',
    'sftp.upload',
  ]);
  assert.deepEqual(result.plan.steps[2].invocation?.args, {
    localPath: '/tmp/nginx.conf',
    remotePath: '/etc/nginx/nginx.conf',
    mode: '644',
  });
  // Every step runs on the whole target: a step on a different set of
  // machines would be a release the operator never asked for.
  for (const frozen of result.plan.steps) {
    assert.deepEqual(frozen.hosts, ['h1', 'h2', 'h3']);
  }
});

test('a step that waits for another says so, and the scheduler can walk it', () => {
  const result = build({
    steps: [
      step({ id: 's1', title: 'Stop nginx', command: 'systemctl stop nginx' }),
      step({ id: 's2', title: 'Upgrade nginx', command: 'apt-get install -y nginx=1.25.*', dependsOn: ['s1'] }),
    ],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.plan.steps[0].dependsOn, []);
  assert.deepEqual(result.plan.steps[1].dependsOn, ['s1']);
});

test('each step keeps its own rollout shape', () => {
  const result = build({
    steps: [
      step({ id: 's1', title: 'Stop nginx', command: 'systemctl stop nginx', strategy: 'all' }),
      step({
        id: 's2',
        title: 'Upgrade nginx',
        command: 'apt-get install -y nginx=1.25.*',
        strategy: 'batch',
        batchSize: 2,
        canaryHostIds: ['h1'],
        gateKind: 'exit-code',
        onFailure: 'continue',
      }),
    ],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.plan.steps[0].rollout, { strategy: 'all', onFailure: 'pause' });
  assert.deepEqual(result.plan.steps[1].rollout, {
    strategy: 'batch',
    batchSize: 2,
    canaryHosts: ['h1'],
    healthCheck: { kind: 'exit-code' },
    onFailure: 'continue',
  });
});

test('a step whose gate has no probe command is refused', () => {
  const result = build({ steps: [step({ gateKind: 'command', gateCommand: '  ' })] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  const [error] = result.errors;
  assert.equal(error.code, 'rollout-invalid');
  assert.match((error as { detail: string }).detail, /healthCheck\.command is required/);
});

test('the shape of a step is the facts the composer shows', () => {
  const shape = summarizeFleetStep(
    ['h1', 'h2', 'h3', 'h4', 'h5'],
    { strategy: 'batch', batchSize: 2, onFailure: 'pause' },
    host => `host-${host}`,
  );

  assert.equal(shape.hostCount, 5);
  assert.equal(shape.strategy, 'batch');
  // Five machines in batches of two make three batches.
  assert.equal(shape.batchCount, 3);
  assert.equal(shape.batchSize, 2);
  assert.deepEqual(shape.canaryLabels, []);
  assert.equal(shape.gateKind, 'none');
  assert.equal(shape.onFailure, 'pause');
});

test('the shape names the canaries and the gate of a step', () => {
  const shape = summarizeFleetStep(
    ['h1', 'h2', 'h3'],
    {
      strategy: 'batch',
      batchSize: 1,
      canaryHosts: ['h1'],
      healthCheck: { kind: 'command', command: 'curl -sf localhost/health' },
      onFailure: 'rollback',
    },
    host => `host-${host}`,
  );

  // The canary is released on its own, so it is a batch of its own.
  assert.deepEqual(shape.canaryLabels, ['host-h1']);
  assert.equal(shape.batchCount, 3);
  assert.equal(shape.gateKind, 'command');
  assert.equal(shape.gateCommand, 'curl -sf localhost/health');
  assert.equal(shape.onFailure, 'rollback');
});

test('a step that goes out all at once is one batch', () => {
  const shape = summarizeFleetStep(
    ['h1', 'h2', 'h3'],
    { strategy: 'all', onFailure: 'continue' },
    host => host,
  );

  assert.equal(shape.batchCount, 1);
  assert.equal(shape.gateKind, 'none');
});

test('the shape of a frozen step is the shape the scheduler walks', () => {
  const result = build();
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const step = result.plan.steps[0];
  const shape = summarizeFleetStep(
    step.hosts,
    step.rollout,
    host => step.hostLabels?.[host] ?? host,
  );

  // The plan freezes the same layout the composer promised.
  assert.equal(shape.batchCount, planRolloutBatches(step.hosts, step.rollout).length);
  assert.deepEqual(shape.canaryLabels, ['web-01']);
});

// --- the restore pair ------------------------------------------------------------

const BACKUP = 'cp nginx.conf nginx.conf.bak';
const RESTORE = 'cp nginx.conf.bak nginx.conf';

test('the plan freezes the restore pair the operator wrote', () => {
  const result = build({
    steps: [step({
      restore: { backupCommand: BACKUP, restoreCommand: RESTORE, autoRestore: true },
    })],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  assert.deepEqual(result.plan.steps[0].restore, {
    backupCommand: BACKUP,
    restoreCommand: RESTORE,
  });
});

test('the backup and the undo each get their own grant, on every machine', () => {
  const result = build({
    steps: [step({
      gateKind: 'command',
      gateCommand: 'curl -sf localhost/health',
      restore: { backupCommand: BACKUP, restoreCommand: RESTORE, autoRestore: true },
    })],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const invocations = stepInvocations(result.plan.steps[0]);
  // The change, the backup, the undo and the health probe — one per machine.
  assert.equal(invocations.length, 12);
  assert.deepEqual(invocations.map(call => call.args.command), [
    'apt-get install -y nginx=1.25.*',
    'apt-get install -y nginx=1.25.*',
    'apt-get install -y nginx=1.25.*',
    BACKUP,
    BACKUP,
    BACKUP,
    RESTORE,
    RESTORE,
    RESTORE,
    'curl -sf localhost/health',
    'curl -sf localhost/health',
    'curl -sf localhost/health',
  ]);
  assert.deepEqual(invocations.map(call => call.host), [
    'h1', 'h2', 'h3', 'h1', 'h2', 'h3', 'h1', 'h2', 'h3', 'h1', 'h2', 'h3',
  ]);
});

test('switching the automatic restore off keeps the backup in the plan', () => {
  const result = build({
    steps: [step({
      restore: { backupCommand: BACKUP, restoreCommand: RESTORE, autoRestore: false },
    })],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  // The backup still runs — it is a record of what the machine looked like —
  // but nothing is undone automatically.
  assert.deepEqual(result.plan.steps[0].restore, {
    backupCommand: BACKUP,
    restoreCommand: '',
  });
});

test('a step that rolls back without a restore command is refused', () => {
  const result = build({ steps: [step({ onFailure: 'rollback' })] });
  assert.equal(result.ok, false);
  if (result.ok) return;

  assert.deepEqual(result.errors, [{
    code: 'pipeline-invalid',
    errors: [{ code: 'restore-required', stepId: 's1' }],
  }]);
});

test('a restore command without a backup is refused', () => {
  const result = build({
    steps: [step({
      restore: { backupCommand: '', restoreCommand: RESTORE, autoRestore: true },
    })],
  });
  assert.equal(result.ok, false);
  if (result.ok) return;

  assert.deepEqual(result.errors, [{
    code: 'pipeline-invalid',
    errors: [{ code: 'restore-incomplete', stepId: 's1' }],
  }]);
});

test('the shape of a step carries the backup and the undo', () => {
  const shape = summarizeFleetStep(
    ['h1'],
    { strategy: 'all', onFailure: 'rollback' },
    host => host,
    { backupCommand: BACKUP, restoreCommand: RESTORE },
  );

  assert.equal(shape.backupCommand, BACKUP);
  assert.equal(shape.restoreCommand, RESTORE);
});

test('the approval card sees the restore pair the plan froze', () => {
  const result = build({
    steps: [step({
      restore: { backupCommand: BACKUP, restoreCommand: RESTORE, autoRestore: true },
    })],
  });
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const [view] = toPlanStepViews(result.plan);
  assert.deepEqual(view.restore, {
    backupCommand: BACKUP,
    restoreCommand: RESTORE,
  });
});

// --- the summary and the shared verdict -------------------------------------------

test('the summary is the facts of the draft: the machines, the canaries, the steps', () => {
  const summary = summarizeFleetDraft(draft(), TARGETS);

  assert.equal(summary.hostCount, 3);
  assert.deepEqual(summary.canaryLabels, ['web-01']);
  assert.equal(summary.steps.length, 1);
  assert.equal(summary.steps[0].hostCount, 3);
  assert.equal(summary.steps[0].strategy, 'batch');
  assert.equal(summary.steps[0].batchCount, 2);
  assert.equal(summary.steps[0].batchSize, 2);
  assert.equal(summary.steps[0].gateKind, 'command');
  assert.equal(summary.steps[0].gateCommand, 'curl -sf localhost/health');
});

test('the summary and the plan count the batches the same way', () => {
  const result = build();
  assert.equal(result.ok, true);
  if (!result.ok) return;

  const summary = summarizeFleetDraft(draft(), TARGETS);
  const frozen = result.plan.steps[0];
  assert.equal(summary.steps[0].batchCount, planRolloutBatches(frozen.hosts, frozen.rollout!).length);
  assert.deepEqual(summary.steps[0].canaryLabels, ['web-01']);
});

test('the summary does not name a canary the target does not carry', () => {
  // The batch planner only releases a canary that is one of the step's hosts,
  // so a canary outside the target is never released on its own — naming it
  // would promise a first wave that does not exist. The verdict refuses it.
  const summary = summarizeFleetDraft(
    draft({ steps: [step({ canaryHostIds: ['h9'] })] }),
    TARGETS,
  );
  assert.deepEqual(summary.steps[0].canaryLabels, []);

  const errors = validateFleetDraft(
    draft({ steps: [step({ canaryHostIds: ['h9'] })] }),
    { targets: TARGETS },
  );
  assert.equal(errors[0].code, 'rollout-invalid');
});

test('the verdict is one verdict: the summary and the plan agree on readiness', () => {
  const broken = draft({ goal: '  ', hostIds: [], steps: [] });
  const errors = validateFleetDraft(broken, { targets: [] });
  assert.deepEqual(errors.map(error => error.code), [
    'goal-required',
    'target-required',
    'pipeline-invalid',
  ]);

  const result = buildFleetRolloutPlan(broken, { chatSessionId: 'preview', targets: [] });
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.deepEqual(result.errors, errors);
});

test('a ready draft has no verdict against it', () => {
  assert.deepEqual(validateFleetDraft(draft(), { targets: TARGETS }), []);
});

test('the verdict names a target that resolved to nothing', () => {
  const errors = validateFleetDraft(draft(), { targets: [] });
  assert.deepEqual(errors, [{ code: 'target-empty' }]);
});
