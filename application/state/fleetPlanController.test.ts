/**
 * The panel's own rollout cycle.
 *
 * These tests drive the path the operator actually walks: the panel composes
 * a release, raises its own approval card, and the answer is applied by the
 * same `applyPlanAnswer` the chat uses — so the grant the scheduler spends is
 * the grant the card issued.
 *
 * The engine is real on purpose: the permission engine, the plan store, the
 * wave scheduler and the grant store are the ones the app runs, and a call
 * that carries no grant is refused. Only the bridge and the session scope are
 * fakes, because a test has no SSH.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetFleetPanelControllerForTests,
  endFleetPanelRollout,
  getFleetPanelRolloutState,
  inspectFleetPanelRollout,
  reapproveFleetPanelRollout,
  startFleetPanelRollout,
  type FleetPanelRolloutDeps,
} from './fleetPlanController';
import type { FleetRolloutDraft } from './fleetRolloutDraft';
import type { HuntianBridge } from '../../infrastructure/ai/agentBridge';
import { FleetRolloutRegistry } from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import { FleetRunStore } from '../../infrastructure/ai/harness/fleet/runStore';
import type { FleetTarget } from '../../infrastructure/ai/harness/fleet/types';
import type { FleetSessionScope } from '../../infrastructure/ai/harness/orchestration/fleetScope';
import { createPanelPlanRunner } from '../../infrastructure/ai/harness/orchestration/panelRunner';
import type { AuditInput, AuditSink } from '../../infrastructure/ai/harness/policy/auditLog';
import { invocationHash, sharedPlanGrantStore } from '../../infrastructure/ai/harness/policy/planStore';
import type { ToolRunner } from '../../infrastructure/ai/harness/turnDrivers/policyOps/toolExecutor';
import type { InteractionAnswer, InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';

// --- the fleet ----------------------------------------------------------------

const TARGETS: FleetTarget[] = [
  { hostId: 'h1', hostname: '10.0.0.1', label: 'web-01', groupPath: 'prod/web' },
  { hostId: 'h2', hostname: '10.0.0.2', label: 'web-02', groupPath: 'prod/web' },
];

const SESSIONS = TARGETS.map(target => ({
  sessionId: `session-${target.hostId}`,
  hostId: target.hostId,
  hostname: target.hostname,
  label: target.label,
  protocol: 'ssh',
  connected: true,
}));

const COMMAND = 'apt-get install -y nginx=1.25.*';

/** A draft the operator could have composed in the panel. */
function draft(overrides: Partial<FleetRolloutDraft> = {}): FleetRolloutDraft {
  return {
    goal: 'Upgrade nginx to 1.25',
    selector: { kind: 'group', groupPath: 'prod/web' },
    hostIds: TARGETS.map(target => target.hostId),
    steps: [{
      id: 's1',
      title: 'Upgrade nginx to 1.25',
      kind: 'command',
      command: COMMAND,
      upload: { localPath: '', remotePath: '', mode: '' },
      strategy: 'batch',
      batchSize: 2,
      canaryHostIds: [],
      gateKind: 'none',
      gateCommand: '',
      onFailure: 'pause',
      dependsOn: [],
      ...(overrides.steps?.[0]?.restore
        ? { restore: overrides.steps[0].restore }
        : {}),
    }],
    ...overrides,
  };
}

// --- the fakes ------------------------------------------------------------------

/** A bridge that answers every command with an exit code of the test's choosing. */
function fakeBridge(
  executions: Array<{ sessionId: string; command: string }>,
  exitCodeFor: (command: string) => number = () => 0,
): HuntianBridge {
  return {
    aiExec: async (sessionId: string, command: string) => {
      executions.push({ sessionId, command });
      const exitCode = exitCodeFor(command);
      return {
        ok: exitCode === 0,
        stdout: 'ok',
        stderr: exitCode === 0 ? '' : 'boom',
        exitCode,
      };
    },
  } as unknown as HuntianBridge;
}

/** The scope a rollout reaches its machines through: one session per machine. */
function fakeScope(): FleetSessionScope {
  return {
    sessions: () => SESSIONS,
    dialedSessions: () => [],
    resolve: async (host: string) => {
      const match = SESSIONS.find(session => session.hostId === host);
      return match ? { sessionId: match.sessionId, hostId: match.hostId, hostname: match.hostname } : { error: `no session for ${host}` };
    },
    releaseAll: async () => {},
  };
}

function fakeRegistry(): FleetRolloutRegistry {
  let runs: never[] = [];
  return new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: {
        read: () => runs as never,
        write: next => { runs = next as never; },
      },
      now: () => 1000,
    }),
    now: () => 1000,
  });
}

/** An audit sink that keeps what it was told. */
function fakeAudit(): AuditSink & { records: Array<{ sessionId: string; input: AuditInput }> } {
  const records: Array<{ sessionId: string; input: AuditInput }> = [];
  return {
    records,
    record: (sessionId, input) => { records.push({ sessionId, input }); },
  };
}

/**
 * A card channel that answers on the spot.
 *
 * The panel's cards go through this instead of the shared gate, so no
 * interaction timer is armed and the test process has nothing to wait for.
 */
function cardChannel(
  answers: Array<Partial<InteractionAnswer> & { status?: InteractionAnswer['status'] }>,
): {
  raised: InteractionRequest[];
  requestInteraction: (request: InteractionRequest) => Promise<InteractionAnswer>;
} {
  const raised: InteractionRequest[] = [];
  return {
    raised,
    requestInteraction: async (request: InteractionRequest) => {
      raised.push(request);
      const answer = answers[raised.length - 1] ?? {};
      return {
        interactionId: request.interactionId,
        status: 'answered',
        answeredAt: Date.now(),
        ...answer,
      };
    },
  };
}

const APPROVE_ALL = { decisions: { s1: 'approved' as const } };

// --- the tests -------------------------------------------------------------------

test('the panel raises its own card and the answer releases the fleet', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const cards = cardChannel([APPROVE_ALL]);
  const audit = fakeAudit();

  await startFleetPanelRollout(draft(), {
    targets: TARGETS,
    bridge: fakeBridge(executions),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit,
    createScope: () => fakeScope(),
  });

  // The card is the panel's own — the chat renders the 'huntian' source only,
  // so a panel release never shows up in the transcript.
  assert.equal(cards.raised.length, 1);
  const card = cards.raised[0];
  assert.equal(card.kind, 'plan-approval');
  assert.equal(card.source, 'fleet-panel');
  assert.equal(card.backend, 'policy-ops');
  assert.equal(card.title, 'Upgrade nginx to 1.25');
  assert.equal(card.steps?.length, 1);
  assert.deepEqual(card.steps?.[0].hosts, ['h1', 'h2']);
  assert.equal(card.steps?.[0].invocation?.capabilityId, 'terminal.execute');
  assert.equal(card.steps?.[0].invocation?.args.command, COMMAND);

  // The answer ran the frozen call on every machine of the target.
  assert.deepEqual(
    executions.map(execution => execution.sessionId).sort(),
    ['session-h1', 'session-h2'],
  );
  assert.ok(executions.every(execution => execution.command === COMMAND));

  const state = getFleetPanelRolloutState();
  assert.equal(state.phase, 'succeeded');
  assert.equal(state.planId, card.planId);
  assert.equal(state.error, null);
  assert.equal(state.resumable, false);

  // The approval is audited like the chat's, under the panel's own session.
  const approvals = audit.records.filter(record => record.input.kind === 'approval');
  assert.equal(approvals.length, 1);
  assert.equal(approvals[0].input.stepId, 's1');
  assert.equal(approvals[0].input.status, 'approved');
  assert.match(approvals[0].sessionId, /^fleet-panel-/);

  _resetFleetPanelControllerForTests();
});

test('the grant the card issued is one-shot — the same call never runs twice', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const runners: ToolRunner[] = [];
  const cards = cardChannel([APPROVE_ALL]);

  const deps: FleetPanelRolloutDeps = {
    targets: TARGETS,
    bridge: fakeBridge(executions),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit: fakeAudit(),
    createScope: () => fakeScope(),
    createRunner: async options => {
      const runner = await createPanelPlanRunner(options);
      runners.push(runner);
      return runner;
    },
  };

  await startFleetPanelRollout(draft(), deps);

  const planId = getFleetPanelRolloutState().planId!;
  const key = {
    planId,
    stepId: 's1',
    invocationHash: await invocationHash({
      capabilityId: 'terminal.execute',
      args: { command: COMMAND },
      host: 'h1',
    }),
  };
  // The grant the approval issued was spent by the run.
  assert.equal(sharedPlanGrantStore.has(key), false);
  assert.equal(executions.length, 2);

  // Replaying the same frozen call is refused rather than run again.
  const outcome = await runners[0].runToolCall({
    toolCallId: 'call-again',
    toolName: 'terminal_execute',
    args: { sessionId: 'session-h1', command: COMMAND },
    plan: key,
  }, [], 0);
  assert.equal(outcome.isError, true);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.equal(executions.length, 2);

  _resetFleetPanelControllerForTests();
});

test('a call the card did not cover is refused — the panel is not a shortcut', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const runners: ToolRunner[] = [];
  const cards = cardChannel([APPROVE_ALL]);

  await startFleetPanelRollout(draft(), {
    targets: TARGETS,
    bridge: fakeBridge(executions),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit: fakeAudit(),
    createScope: () => fakeScope(),
    createRunner: async options => {
      const runner = await createPanelPlanRunner(options);
      runners.push(runner);
      return runner;
    },
  });

  // A command the card never showed carries no grant, so the engine refuses it
  // rather than falling through to the mode default.
  const outcome = await runners[0].runToolCall({
    toolCallId: 'call-stray',
    toolName: 'terminal_execute',
    args: { sessionId: 'session-h1', command: 'rm -rf /var/lib/app' },
  }, [], 0);
  assert.equal(outcome.isError, true);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.equal(executions.length, 2);

  _resetFleetPanelControllerForTests();
});

test('a failed step pauses the release and the rest can be approved again', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  let broken = true;
  const cards = cardChannel([APPROVE_ALL, APPROVE_ALL]);
  const audit = fakeAudit();

  const deps: FleetPanelRolloutDeps = {
    targets: TARGETS,
    bridge: fakeBridge(executions, () => (broken ? 1 : 0)),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit,
    createScope: () => fakeScope(),
  };

  await startFleetPanelRollout(draft(), deps);

  // The change failed on both machines, so the release paused.
  const failed = getFleetPanelRolloutState();
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.resumable, true);
  assert.match(failed.error ?? '', /paused/i);

  // The operator approves the remaining work again: a fresh card, a fresh
  // grant, and the machines that already succeeded are not touched twice.
  broken = false;
  await reapproveFleetPanelRollout();

  assert.equal(cards.raised.length, 2);
  assert.notEqual(cards.raised[1].interactionId, cards.raised[0].interactionId);
  assert.equal(cards.raised[1].source, 'fleet-panel');

  const state = getFleetPanelRolloutState();
  assert.equal(state.phase, 'succeeded');
  assert.equal(state.planId, cards.raised[1].planId);
  // Two rounds of two machines: the failed round ran, the repaired one ran too.
  assert.equal(executions.length, 4);

  _resetFleetPanelControllerForTests();
});

test('the panel rechecks a failed canary probe without repeating the change', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const cards = cardChannel([APPROVE_ALL, APPROVE_ALL, APPROVE_ALL]);
  let probes = 0;
  await startFleetPanelRollout(draft({ steps: [{
    ...draft().steps[0], batchSize: 1, gateKind: 'command', gateCommand: 'probe',
  }] }), {
    targets: TARGETS, requestInteraction: cards.requestInteraction, registry: fakeRegistry(),
    bridge: fakeBridge(executions, command => command === 'probe' && ++probes === 1 ? 1 : 0),
    audit: fakeAudit(), createScope: () => fakeScope(),
  });
  assert.equal(getFleetPanelRolloutState().recovery, 'verify');
  await reapproveFleetPanelRollout();
  assert.deepEqual(executions.map(call => call.command), [COMMAND, 'probe', 'probe']);
  assert.deepEqual(cards.raised[1].steps?.[0].hosts, ['h1']);
  assert.equal(cards.raised[1].source, 'fleet-panel');
  await reapproveFleetPanelRollout();
  assert.deepEqual(cards.raised[2].steps?.[0].hosts, ['h2']);
  assert.deepEqual(executions.filter(call => call.command === COMMAND).map(call => call.sessionId), ['session-h1', 'session-h2']);
  assert.equal(getFleetPanelRolloutState().phase, 'succeeded');
  _resetFleetPanelControllerForTests();
});

test('bridge disconnect without a receipt never triggers a restore or full retry', async () => {
  _resetFleetPanelControllerForTests();
  const actions: string[] = [];
  const cards = cardChannel([APPROVE_ALL, APPROVE_ALL]);
  const bridge = { aiExec: async (_session: string, command: string) => {
    actions.push(command);
    return command === 'backup' ? { ok: true, exitCode: 0 } : { ok: false, error: 'connection lost' };
  } } as unknown as HuntianBridge;
  await startFleetPanelRollout(draft({ steps: [{ ...draft().steps[0], batchSize: 1,
    restore: { backupCommand: 'backup', restoreCommand: 'restore', autoRestore: true },
  }] }), { targets: TARGETS, bridge, requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(), audit: fakeAudit(), createScope: () => fakeScope() });
  await reapproveFleetPanelRollout();
  assert.deepEqual(actions, ['backup', COMMAND]);
  assert.equal(getFleetPanelRolloutState().recovery, 'unknown');
  assert.equal(getFleetPanelRolloutState().resumable, false);
  _resetFleetPanelControllerForTests();
});

test('unknown upload checks only the attempted host via stat, never an upload or automatic approval', async () => {
  _resetFleetPanelControllerForTests();
  const calls: Array<[string, Record<string, unknown>]> = [];
  const cards = cardChannel([APPROVE_ALL, APPROVE_ALL]);
  const bridge = { aiCapability: async (method: string, args: Record<string, unknown>) => {
    calls.push([method, args]);
    if (method === 'huntian/sftp/upload') return { ok: false, error: 'lost receipt' };
    return { ok: true, stat: { type: 'file', sizeKnown: true, size: 123 } };
  } } as unknown as HuntianBridge;
  await startFleetPanelRollout(draft({ steps: [{ ...draft().steps[0], batchSize: 1, kind: 'upload',
    upload: { localPath: 'release.txt', remotePath: '/srv/release.txt', mode: '' },
  }] }), { targets: TARGETS, bridge, requestInteraction: cards.requestInteraction, registry: fakeRegistry(),
    audit: fakeAudit(), createScope: () => fakeScope() });
  assert.equal(getFleetPanelRolloutState().resumable, false);
  assert.equal(getFleetPanelRolloutState().canInspect, true);
  await reapproveFleetPanelRollout();
  assert.equal(calls.length, 1);
  await inspectFleetPanelRollout();
  assert.deepEqual(calls.map(c => c[0]), ['huntian/sftp/upload', 'huntian/sftp/stat']);
  assert.deepEqual(calls[1][1], { sessionId: 'session-h1', path: '/srv/release.txt' });
  assert.equal(cards.raised[1].source, 'fleet-panel');
  assert.deepEqual(cards.raised[1].steps?.[0].hosts, ['h1']);
  assert.equal(getFleetPanelRolloutState().resumable, false);
  assert.equal(getFleetPanelRolloutState().inspection?.[0].size, 123);
  assert.equal(getFleetPanelRolloutState().phase, 'failed');
  _resetFleetPanelControllerForTests();
});

test('the panel blocks full-step replay after a partial change', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const cards = cardChannel([APPROVE_ALL, APPROVE_ALL]);
  await startFleetPanelRollout(draft(), {
    targets: TARGETS, requestInteraction: cards.requestInteraction, registry: fakeRegistry(),
    bridge: fakeBridge(executions, () => executions.length === 1 ? 0 : 1),
    audit: fakeAudit(), createScope: () => fakeScope(),
  });
  assert.equal(getFleetPanelRolloutState().resumable, false);
  await reapproveFleetPanelRollout();
  assert.equal(cards.raised.length, 1);
  assert.equal(executions.length, 2);
  _resetFleetPanelControllerForTests();
});

test('a rolled-back release cannot be approved again', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const cards = cardChannel([APPROVE_ALL]);
  const audit = fakeAudit();

  await startFleetPanelRollout(
    draft({
      steps: [{
        ...draft().steps[0],
        onFailure: 'rollback',
        restore: {
          backupCommand: 'cp nginx.conf nginx.conf.bak',
          restoreCommand: 'cp nginx.conf.bak nginx.conf',
          autoRestore: true,
        },
      }],
    }),
    {
      targets: TARGETS,
      bridge: fakeBridge(executions, command => (command === COMMAND ? 1 : 0)),
      requestInteraction: cards.requestInteraction,
      registry: fakeRegistry(),
      audit,
      createScope: () => fakeScope(),
    },
  );

  // The release was rolled back, so there is nothing left to approve.
  const rolledBack = getFleetPanelRolloutState();
  assert.equal(rolledBack.phase, 'failed');
  assert.equal(rolledBack.resumable, false);

  const before = cards.raised.length;
  await reapproveFleetPanelRollout();

  const state = getFleetPanelRolloutState();
  assert.equal(state.phase, 'failed');
  assert.equal(state.resumable, false);
  assert.match(state.error ?? '', /rolled back/i);
  assert.equal(cards.raised.length, before, 'a rolled-back release must not raise a card');

  _resetFleetPanelControllerForTests();
});

test('a deferred card leaves the release waiting and nothing runs', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const cards = cardChannel([{ status: 'deferred' }]);

  await startFleetPanelRollout(draft(), {
    targets: TARGETS,
    bridge: fakeBridge(executions),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit: fakeAudit(),
    createScope: () => fakeScope(),
  });

  const state = getFleetPanelRolloutState();
  assert.equal(state.phase, 'awaiting-approval');
  assert.equal(state.request, null);
  assert.equal(state.resumable, true);
  assert.deepEqual(executions, []);

  _resetFleetPanelControllerForTests();
});

test('a rejected card closes the release without touching a machine', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const cards = cardChannel([{ decisions: { s1: 'rejected' as const } }]);

  await startFleetPanelRollout(draft(), {
    targets: TARGETS,
    bridge: fakeBridge(executions),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit: fakeAudit(),
    createScope: () => fakeScope(),
  });

  const state = getFleetPanelRolloutState();
  assert.equal(state.phase, 'rejected');
  assert.equal(state.resumable, false);
  assert.deepEqual(executions, []);

  _resetFleetPanelControllerForTests();
});

test('a draft the harness refuses never reaches a card', async () => {
  _resetFleetPanelControllerForTests();
  const cards = cardChannel([APPROVE_ALL]);

  await startFleetPanelRollout(draft({ goal: '   ' }), {
    targets: TARGETS,
    bridge: fakeBridge([]),
    requestInteraction: cards.requestInteraction,
    registry: fakeRegistry(),
    audit: fakeAudit(),
    createScope: () => fakeScope(),
  });

  const state = getFleetPanelRolloutState();
  assert.equal(state.phase, 'failed');
  assert.deepEqual(state.errorCodes, ['goal-required']);
  assert.equal(cards.raised.length, 0);

  _resetFleetPanelControllerForTests();
});

test('ending a failed release does not retry, roll back or delete its receipt', async () => {
  _resetFleetPanelControllerForTests();
  const executions: Array<{ sessionId: string; command: string }> = [];
  const registry = fakeRegistry();
  await startFleetPanelRollout(draft(), {
    targets: TARGETS, bridge: fakeBridge(executions, () => 1), registry,
    requestInteraction: cardChannel([APPROVE_ALL]).requestInteraction,
    audit: fakeAudit(), createScope: () => fakeScope(),
  });
  const failed = getFleetPanelRolloutState();
  assert.equal(endFleetPanelRollout({ ...failed }), false);
  assert.equal(endFleetPanelRollout(failed), true);
  assert.equal(endFleetPanelRollout(failed), false);
  await reapproveFleetPanelRollout();
  assert.equal(getFleetPanelRolloutState().phase, 'idle');
  assert.equal(registry.history().length, 1);
  assert.equal(executions.length, 2);
});
