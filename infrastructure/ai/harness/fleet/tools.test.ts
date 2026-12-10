import test from 'node:test';
import assert from 'node:assert/strict';

import type { ArchitectureDocumentError } from '../../../../domain/architectureDocument';
import type { ArchitectureDeclaration } from '../../../../domain/models/architecture';
import {
  _resetArchitectureDocumentWriterForTests,
  setArchitectureDocumentWriter,
} from './architectureRegistry';
import { FleetRunStore, type FleetRunRecord } from './runStore';
import { FleetRolloutRegistry } from './rolloutRegistry';
import {
  _resetFleetTargetResolverForTests,
  setFleetTargetResolver,
} from './targetRegistry';
import {
  setFleetDraftAccess,
  type FleetDraftAccess,
  type FleetDraftView,
} from './draftRegistry';
import {
  executeFleetCapability,
  executeFleetRolloutControl,
  executeFleetRolloutRollback,
  executeFleetRolloutStatus,
  executeFleetTargetsResolve,
  type FleetArchitectureListView,
  type FleetArchitectureSetView,
  type FleetControlView,
  type FleetDraftToolView,
  type FleetRollbackView,
  type FleetRolloutHistoryView,
  type FleetRolloutView,
  type FleetTargetsView,
} from './tools';

const HOSTS = [
  { hostId: 'web-1', label: 'web-01', hostname: '10.0.0.10', groupPath: 'prod/web' },
  { hostId: 'web-2', label: 'web-02', hostname: '10.0.0.11', groupPath: 'prod/web/canary' },
];

function makeRegistry(): FleetRolloutRegistry {
  let runs: FleetRunRecord[] = [];
  return new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: { read: () => runs, write: next => { runs = next; } },
      now: () => 1000,
    }),
    now: () => 1000,
  });
}

/** The error a fleet tool returns instead of a result. */
function failureOf(result: unknown): string {
  const error = (result as { error?: unknown }).error;
  assert.equal(typeof error, 'string', 'expected the tool to fail');
  return String(error);
}

function withTargets(run: () => unknown): unknown {
  setFleetTargetResolver(group => (group === 'prod/web'
    ? HOSTS.map(({ hostId, hostname, groupPath, label }) => ({ hostId, hostname, groupPath, label }))
    : []));
  try {
    return run();
  } finally {
    _resetFleetTargetResolverForTests();
  }
}

test('resolving a group lists the machines a rollout would touch', () => {
  const result = withTargets(
    () => executeFleetTargetsResolve({ group: ' prod/web ' }),
  ) as FleetTargetsView;
  assert.equal(result.hostCount, 2);
  assert.deepEqual(result.hosts.map(host => host.hostId), ['web-1', 'web-2']);
  assert.equal(result.hosts[0].hostname, '10.0.0.10');
});

test('resolving targets says so when the group is empty or missing', () => {
  assert.match(
    failureOf(executeFleetTargetsResolve({})),
    /group is required/,
  );
  const empty = withTargets(
    () => executeFleetTargetsResolve({ group: 'prod/db' }),
  ) as FleetTargetsView;
  assert.equal(empty.hostCount, 0);
  assert.match(empty.note!, /No saved host is in "prod\/db"/);
});

test('resolving targets needs the app to have registered a resolver', () => {
  _resetFleetTargetResolverForTests();
  assert.match(
    failureOf(executeFleetTargetsResolve({ group: 'prod/web' })),
    /unavailable in this environment/,
  );
});

test('status defaults to the rollout this chat is running', () => {
  const registry = makeRegistry();
  registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });
  registry.begin({ planId: 'plan-2', title: 'redis', chatSessionId: 'chat-2', hosts: HOSTS });

  const mine = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status',
    args: {},
    chatSessionId: 'chat-1',
    registry,
  }) as FleetRolloutView;
  assert.equal(mine.planId, 'plan-1');
  assert.equal(mine.phase, 'running');
  assert.equal(mine.live, true);
  assert.deepEqual(mine.counts, { pending: 2 });
  assert.equal(mine.hosts[0].label, 'web-01');
});

test('status resolves by run id or by plan id', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });

  const byRun = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: { runId: control.runId }, registry,
  }) as FleetRolloutView;
  assert.equal(byRun.runId, control.runId);

  const byPlan = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: { planId: 'plan-1' }, registry,
  }) as FleetRolloutView;
  assert.equal(byPlan.runId, control.runId);
});

test('status with a limit lists the recent rollouts instead of resolving one', () => {
  const registry = makeRegistry();
  const first = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });
  registry.begin({ planId: 'plan-2', title: 'redis', hosts: HOSTS });
  registry.recordHostEnd(first.runId, { hostId: 'web-1' }, { status: 'succeeded', exitCode: 0 });
  registry.end(first.runId, 'completed');

  const history = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: { limit: 1 }, registry,
  }) as FleetRolloutHistoryView;
  assert.equal(history.rollouts.length, 1);
  assert.equal(history.rollouts[0].title, 'redis');
  assert.equal(history.rollouts[0].live, true);
  assert.deepEqual(Object.keys(history.rollouts[0]).sort(), [
    'failed', 'hostCount', 'live', 'phase', 'planId', 'runId', 'startedAt', 'succeeded', 'title',
  ], 'the history view stays brief');
});

test('status says what to do when no rollout matches', () => {
  const registry = makeRegistry();
  const result = executeFleetRolloutStatus({
    capabilityId: 'fleet.rollout.status', args: {}, chatSessionId: 'chat-1', registry,
  });
  assert.match(failureOf(result), /No fleet rollout matches this chat/);
  assert.match(failureOf(result), /fleet_rollout_status with limit/);
});

test('pause and resume drive the rollout this chat is running', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });

  const paused = executeFleetRolloutControl('pause', {
    capabilityId: 'fleet.rollout.pause', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetControlView;
  assert.equal(paused.ok, true);
  assert.equal(paused.action, 'pause');
  assert.equal(paused.phase, 'paused');
  assert.equal(registry.snapshot(control.runId)?.phase, 'paused');

  const resumed = executeFleetRolloutControl('resume', {
    capabilityId: 'fleet.rollout.resume', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetControlView;
  assert.equal(resumed.phase, 'running');
});

test('abort records the reason the model gave', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });

  const result = executeFleetRolloutControl('abort', {
    capabilityId: 'fleet.rollout.abort',
    args: { reason: 'The user asked to stop.' },
    chatSessionId: 'chat-1',
    registry,
  }) as FleetControlView;
  assert.equal(result.ok, true);
  assert.equal(registry.snapshot(control.runId)?.phase, 'aborted');
  assert.equal(control.signal.reason, 'The user asked to stop.');
});

test('controlling a rollout that is not in flight reports why', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });
  registry.end(control.runId, 'completed');

  const finished = executeFleetRolloutControl('pause', {
    capabilityId: 'fleet.rollout.pause', args: { runId: control.runId }, registry,
  });
  assert.match(failureOf(finished), /not in flight \(it is completed\)/);

  const none = executeFleetRolloutControl('pause', {
    capabilityId: 'fleet.rollout.pause', args: {}, chatSessionId: 'chat-1', registry,
  });
  assert.match(failureOf(none), /No fleet rollout is running in this chat/);
});

test('rollback halts a live rollout and names the machines it changed', () => {
  const registry = makeRegistry();
  const control = registry.begin({
    planId: 'plan-1',
    title: 'nginx',
    chatSessionId: 'chat-1',
    hosts: HOSTS.map(host => ({ ...host, stepId: 's1' })),
  });
  registry.recordHostEnd(control.runId, { hostId: 'web-1', stepId: 's1' }, {
    status: 'succeeded',
    exitCode: 0,
  });
  registry.recordHostEnd(control.runId, { hostId: 'web-2', stepId: 's1' }, {
    status: 'failed',
    exitCode: 1,
    reason: 'nginx -t failed',
  });

  const result = executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetRollbackView;
  assert.equal(result.ok, true);
  assert.equal(result.stopped, true);
  assert.equal(registry.snapshot(control.runId)?.phase, 'aborted');
  assert.deepEqual(result.changedHosts, [{ hostId: 'web-1', label: 'web-01' }]);
  assert.deepEqual(result.inconclusiveHosts, [{ hostId: 'web-2', label: 'web-02' }]);
  assert.match(result.nextStep, /plan_propose/);
});

test('rolling back a finished rollout reports without touching it', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });
  registry.recordHostEnd(control.runId, { hostId: 'web-1' }, { status: 'succeeded', exitCode: 0 });
  registry.end(control.runId, 'completed');

  const result = executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback', args: { runId: control.runId }, registry,
  }) as FleetRollbackView;
  assert.equal(result.stopped, false);
  assert.equal(result.phase, 'completed');
  assert.deepEqual(result.changedHosts, [{ hostId: 'web-1', label: 'web-01' }]);
});

test('rolling back before anything ran has nothing to undo', () => {
  const registry = makeRegistry();
  const control = registry.begin({ planId: 'plan-1', title: 'nginx', hosts: HOSTS });

  const result = executeFleetRolloutRollback({
    capabilityId: 'fleet.rollout.rollback', args: { runId: control.runId }, registry,
  }) as FleetRollbackView;
  assert.equal(result.stopped, true);
  assert.deepEqual(result.changedHosts, []);
  assert.equal(result.nextStep, 'No machine ran a step, so there is nothing to undo.');
});

test('the dispatcher routes every fleet capability', () => {
  const registry = makeRegistry();
  registry.begin({ planId: 'plan-1', title: 'nginx', chatSessionId: 'chat-1', hosts: HOSTS });

  const status = executeFleetCapability({
    capabilityId: 'fleet.rollout.status', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetRolloutView;
  assert.equal(status.planId, 'plan-1');

  const paused = executeFleetCapability({
    capabilityId: 'fleet.rollout.pause', args: {}, chatSessionId: 'chat-1', registry,
  }) as FleetControlView;
  assert.equal(paused.phase, 'paused');

  const unknown = executeFleetCapability({
    capabilityId: 'fleet.rollout.explode', args: {}, registry,
  });
  assert.match(failureOf(unknown), /No fleet executor registered for "fleet.rollout.explode"/);
});

test('the dispatcher resolves fleet targets through the registered resolver', () => {
  const result = withTargets(() => executeFleetCapability({
    capabilityId: 'fleet.targets.resolve', args: { group: 'prod/web' },
  })) as FleetTargetsView;
  assert.equal(result.hostCount, 2);
});

const ARCHITECTURE = `name: Web tier
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: Frontend
        requirements:
          - kind: software
            name: nginx
            version: "1.25"
`;

/** A writer that keeps the declarations the way the app's store does. */
function withWriter(run: (kept: Map<string, ArchitectureDeclaration>) => unknown): unknown {
  const kept = new Map<string, ArchitectureDeclaration>();
  setArchitectureDocumentWriter({
    list: () => [...kept.values()],
    save: (declaration) => {
      const previous = kept.get(declaration.id);
      const saved = {
        ...declaration,
        version: previous ? previous.version + 1 : 1,
        updatedAt: 1000,
      };
      kept.set(saved.id, saved);
      return saved;
    },
  });
  try {
    return run(kept);
  } finally {
    _resetArchitectureDocumentWriterForTests();
  }
}

test('a document the conversation produced is kept', () => {
  const result = withWriter(() => executeFleetCapability({
    capabilityId: 'fleet.architecture.set', args: { yaml: ARCHITECTURE },
  })) as FleetArchitectureSetView;

  assert.equal(result.ok, true);
  assert.equal(result.name, 'Web tier');
  assert.equal(result.unitCount, 1);
  assert.equal(result.assetCount, 1);
  assert.equal(result.version, 1);
});

test('a document with a problem is not kept, and the path that holds it is named', () => {
  withWriter((kept) => {
    const result = executeFleetCapability({
      capabilityId: 'fleet.architecture.set',
      args: { yaml: ARCHITECTURE.replace('requirements:', 'requirments:') },
    }) as { error: string; errors?: ArchitectureDocumentError[] };

    assert.match(result.error, /problem/);
    // The misspelled key is named, and so is the field it was meant for.
    assert.ok(result.errors?.some(error => error.path === 'units[0].assets[0].requirments'));
    assert.ok(result.errors?.some(error => error.path === 'units[0].assets[0].requirements'));
    // Nothing was kept: a document with an error is not a declaration.
    assert.equal(kept.size, 0);
  });
});

test('a document can replace the one it was read as', () => {
  const result = withWriter((kept) => {
    executeFleetCapability({
      capabilityId: 'fleet.architecture.set', args: { yaml: ARCHITECTURE },
    });
    const first = [...kept.values()][0];
    const second = executeFleetCapability({
      capabilityId: 'fleet.architecture.set',
      args: { yaml: ARCHITECTURE.replace('Web tier', 'Data tier'), declarationId: first.id },
    }) as FleetArchitectureSetView;
    return { second, kept };
  }) as { second: FleetArchitectureSetView; kept: Map<string, ArchitectureDeclaration> };

  // The same declaration, one version further on — not a second declaration.
  assert.equal(result.second.id, result.second.id);
  assert.equal(result.second.version, 2);
  assert.equal(result.kept.size, 1);
  assert.equal(result.second.name, 'Data tier');
});

test('the declarations the operator keeps are readable, with their documents', () => {
  const result = withWriter(() => {
    executeFleetCapability({
      capabilityId: 'fleet.architecture.set', args: { yaml: ARCHITECTURE },
    });
    return executeFleetCapability({
      capabilityId: 'fleet.architecture.list', args: {},
    });
  }) as FleetArchitectureListView;

  assert.equal(result.declarations.length, 1);
  assert.equal(result.declarations[0].name, 'Web tier');
  // The document itself, so a revision starts from what was written.
  assert.match(result.declarations[0].yaml, /name: Web tier/);
  assert.match(result.declarations[0].yaml, /assetKey: web-01/);
});

test('architecture documents are unavailable when no writer is registered', () => {
  const list = executeFleetCapability({
    capabilityId: 'fleet.architecture.list', args: {},
  });
  assert.match(failureOf(list), /unavailable/);

  const set = executeFleetCapability({
    capabilityId: 'fleet.architecture.set', args: { yaml: ARCHITECTURE },
  });
  assert.match(failureOf(set), /unavailable/);
});

test('a document without yaml is refused', () => {
  const result = withWriter(() => executeFleetCapability({
    capabilityId: 'fleet.architecture.set', args: {},
  }));
  assert.match(failureOf(result), /yaml is required/);
});

/** The draft the harness reads: a release the operator is composing. */
function baseDraftView(): FleetDraftView {
  return {
    hasContent: true,
    goal: 'Upgrade nginx to 1.25',
    targetKind: 'group',
    targetLabel: 'prod/web',
    hostIds: ['web-1', 'web-2'],
    hostCount: 2,
    steps: [{
      number: 1,
      id: 'step-1',
      title: 'Upgrade nginx to 1.25',
      kind: 'command',
      command: 'apt-get install -y nginx=1.25.*',
      localPath: '',
      remotePath: '',
      strategy: 'batch',
      batchSize: 2,
      canaryHostIds: ['web-1'],
      gateKind: 'command',
      gateCommand: 'curl -sf localhost/health',
      onFailure: 'pause',
      dependsOn: [],
    }],
    ready: true,
    issues: [],
    released: false,
  };
}

/** An accessor that keeps the draft in memory, the way the app's store does. */
function withDraft(
  run: (access: FleetDraftAccess) => unknown,
  initial: FleetDraftView = baseDraftView(),
): unknown {
  let view: FleetDraftView = initial;
  const access: FleetDraftAccess = {
    get: () => view,
    set: (patch) => {
      if (patch.goal !== undefined) view = { ...view, goal: patch.goal };
      if (patch.groupPath !== undefined) {
        view = { ...view, targetKind: 'group', targetLabel: patch.groupPath };
      }
      return { ok: true, view };
    },
  };
  setFleetDraftAccess(access);
  try {
    return run(access);
  } finally {
    setFleetDraftAccess(undefined);
  }
}

test('the draft is read as the goal, the target and the steps', () => {
  const view = withDraft(() => executeFleetCapability({
    capabilityId: 'fleet.draft.get', args: {},
  })) as FleetDraftToolView;

  assert.equal(view.goal, 'Upgrade nginx to 1.25');
  assert.equal(view.target.kind, 'group');
  assert.equal(view.target.label, 'prod/web');
  assert.equal(view.target.hostCount, 2);
  assert.equal(view.steps.length, 1);
  assert.equal(view.steps[0].number, 1);
  assert.equal(view.steps[0].command, 'apt-get install -y nginx=1.25.*');
  assert.deepEqual(view.steps[0].canaryHostIds, ['web-1']);
  assert.equal(view.steps[0].gate, 'command');
  assert.equal(view.ready, true);
});

test('what the draft is missing is said in the harness\'s own words', () => {
  const view = withDraft(() => executeFleetCapability({
    capabilityId: 'fleet.draft.get', args: {},
  }), {
    ...baseDraftView(),
    ready: false,
    issues: [
      { code: 'target-required' },
      { code: 'command-required', stepNumber: 2 },
    ],
  }) as FleetDraftToolView;

  assert.equal(view.ready, false);
  assert.deepEqual(view.issues, [
    'Pick a target.',
    'Step 2: A command is required.',
  ]);
});

test('changing the draft changes it and nothing else', () => {
  const view = withDraft(() => executeFleetCapability({
    capabilityId: 'fleet.draft.set', args: { groupPath: 'prod/db' },
  })) as FleetDraftToolView;

  assert.equal(view.target.label, 'prod/db');
  // The steps are still there: a target change is not a new release.
  assert.equal(view.steps.length, 1);
});

test('a patch of the wrong shape is refused and named', () => {
  const result = withDraft(() => executeFleetCapability({
    capabilityId: 'fleet.draft.set', args: { hostIds: 'web-1' },
  }));
  assert.match(failureOf(result), /hostIds must be a list of host ids/);
});

test('a step of the wrong shape is refused and named', () => {
  const result = withDraft(() => executeFleetCapability({
    capabilityId: 'fleet.draft.set', args: { steps: [{ title: 7 }] },
  }));
  assert.match(failureOf(result), /Step 1: title must be a string/);
});

test('the draft is unavailable when the app has not registered it', () => {
  const get = executeFleetCapability({ capabilityId: 'fleet.draft.get', args: {} });
  assert.match(failureOf(get), /unavailable/);

  const set = executeFleetCapability({ capabilityId: 'fleet.draft.set', args: { goal: 'x' } });
  assert.match(failureOf(set), /unavailable/);
});
