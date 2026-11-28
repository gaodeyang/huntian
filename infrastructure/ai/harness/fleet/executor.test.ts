import test from 'node:test';
import assert from 'node:assert/strict';

import type { HuntianBridge } from '../../agentBridge';
import { InMemoryPlanGrantStore, PermissionEngine } from '../policy/permissionEngine';
import { executeFleetCommand, MAX_FLEET_OUTPUT_CHARS, previewFleetPermissions } from './executor';
import { FleetRunStore, type FleetRunRecord, type FleetRunStorage } from './runStore';
import type { FleetSessionProvider } from './sessionPool';
import type { FleetTarget } from './types';

function makeRunStorage(): FleetRunStorage {
  let runs: FleetRunRecord[] = [];
  return {
    read: () => runs,
    write: next => { runs = next; },
  };
}

const WEB: FleetTarget = { hostId: 'web-1', hostname: '10.0.0.10', label: 'web-1', groupPath: 'prod/web' };
const API: FleetTarget = { hostId: 'api-1', hostname: '10.0.0.11', label: 'api-1', groupPath: 'prod/web' };

interface ExecOutcome {
  ok: boolean;
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  error?: string;
}

function makeBridge(outcomes: Record<string, ExecOutcome> = {}): HuntianBridge {
  return {
    async aiExec(sessionId) {
      const outcome = outcomes[sessionId] ?? { ok: true, stdout: 'ok', exitCode: 0 };
      return outcome;
    },
  };
}

function makeSessions(options: { failures?: Record<string, string> } = {}): {
  provider: FleetSessionProvider;
  acquired: string[];
  released: () => number;
} {
  const acquired: string[] = [];
  let released = 0;
  const provider: FleetSessionProvider = {
    async acquire(target) {
      const failure = options.failures?.[target.hostId];
      if (failure) {
        return { ok: false, reason: 'unreachable', message: failure };
      }
      acquired.push(target.hostId);
      return {
        ok: true,
        session: {
          hostId: target.hostId,
          hostname: target.hostname,
          label: target.label,
          sessionId: `sess-${target.hostId}`,
          owned: true,
        },
      };
    },
    async releaseAll() {
      released += 1;
    },
  };
  return { provider, acquired, released: () => released };
}

test('a host denied by a rule is recorded and never dialed', async () => {
  const engine = new PermissionEngine({
    rules: [{ id: 'deny-web', behavior: 'deny', target: 'host:web-1' }],
  });
  const sessions = makeSessions();

  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge(),
      permissionEngine: engine,
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [WEB, API] },
  );

  const web = outcome.results.find(result => result.hostId === 'web-1');
  assert.equal(web?.status, 'denied');
  assert.match(web?.reason ?? '', /rule/i);
  assert.deepEqual(sessions.acquired, ['api-1'], 'the denied host was never dialed');
});

test('a batch that needs an approval asks once, not once per machine', async () => {
  const engine = new PermissionEngine({
    rules: [{ id: 'ask-all', behavior: 'ask', capabilityId: 'terminal.execute' }],
  });
  const sessions = makeSessions();
  const approvals: Array<{ command: string; hosts: string[] }> = [];

  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge(),
      permissionEngine: engine,
      permissionMode: 'auto',
      sessions: sessions.provider,
      requestApproval: async request => {
        approvals.push({
          command: request.command,
          hosts: request.hosts.map(host => host.hostId),
        });
        return true;
      },
    },
    { command: 'uptime', targets: [WEB, API] },
  );

  assert.equal(approvals.length, 1, 'one approval for the whole batch');
  assert.deepEqual(approvals[0].hosts, ['web-1', 'api-1']);
  assert.equal(outcome.approved, true);
  assert.deepEqual(sessions.acquired.sort(), ['api-1', 'web-1']);
});

test('a refused approval skips the batch without dialing anything', async () => {
  const engine = new PermissionEngine({
    rules: [{ id: 'ask-all', behavior: 'ask', capabilityId: 'terminal.execute' }],
  });
  const sessions = makeSessions();

  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge(),
      permissionEngine: engine,
      permissionMode: 'auto',
      sessions: sessions.provider,
      requestApproval: async () => false,
    },
    { command: 'uptime', targets: [WEB, API] },
  );

  assert.equal(outcome.approved, false);
  assert.deepEqual(sessions.acquired, []);
  assert.deepEqual(outcome.results.map(result => result.status), ['skipped', 'skipped']);
});

test('the exit code decides the per-machine status', async () => {
  const sessions = makeSessions();
  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge({
        'sess-web-1': { ok: true, stdout: 'ok', exitCode: 0 },
        'sess-api-1': { ok: true, stdout: 'boom', stderr: 'failed', exitCode: 3 },
      }),
      permissionEngine: new PermissionEngine(),
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [WEB, API] },
  );

  const web = outcome.results.find(result => result.hostId === 'web-1');
  const api = outcome.results.find(result => result.hostId === 'api-1');
  assert.equal(web?.status, 'succeeded');
  assert.equal(web?.exitCode, 0);
  assert.equal(api?.status, 'failed');
  assert.equal(api?.exitCode, 3);
  assert.match(api?.reason ?? '', /exited with code 3/);
});

test('a machine that cannot be reached does not stop the batch', async () => {
  const sessions = makeSessions({ failures: { 'web-1': 'Could not connect to "web-1": ECONNREFUSED' } });
  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge(),
      permissionEngine: new PermissionEngine(),
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [WEB, API] },
  );

  const web = outcome.results.find(result => result.hostId === 'web-1');
  const api = outcome.results.find(result => result.hostId === 'api-1');
  assert.equal(web?.status, 'unreachable');
  assert.match(web?.reason ?? '', /ECONNREFUSED/);
  assert.equal(api?.status, 'succeeded');
});

test('a failing exec is an error, not a silent success', async () => {
  const sessions = makeSessions();
  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge({ 'sess-web-1': { ok: false, error: 'the session closed' } }),
      permissionEngine: new PermissionEngine(),
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [WEB] },
  );

  assert.equal(outcome.results[0].status, 'error');
  assert.match(outcome.results[0].reason ?? '', /the session closed/);
});

test('captured output is redacted and truncated', async () => {
  const sessions = makeSessions();
  const long = 'x'.repeat(MAX_FLEET_OUTPUT_CHARS + 500);
  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge({
        'sess-web-1': { ok: true, stdout: `password=hunter2\n${long}`, exitCode: 0 },
      }),
      permissionEngine: new PermissionEngine(),
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [WEB] },
  );

  const stdout = outcome.results[0].stdout;
  assert.ok(!stdout.includes('hunter2'), 'the secret never reaches the run record');
  assert.match(stdout, /\[REDACTED\]/);
  assert.match(stdout, /\[truncated \d+ chars\]$/);
  assert.ok(stdout.length < long.length);
});

test('the fleet sessions are released when the batch ends', async () => {
  const sessions = makeSessions();
  await executeFleetCommand(
    {
      bridge: makeBridge(),
      permissionEngine: new PermissionEngine(),
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [WEB] },
  );
  assert.equal(sessions.released(), 1);
});

test('the run store follows the rollout live', async () => {
  const storage = makeRunStorage();
  const store = new FleetRunStore({ storage });
  const run = store.createRun({ command: 'uptime', targets: [WEB, API] });
  const sessions = makeSessions();

  await executeFleetCommand(
    {
      bridge: makeBridge({
        'sess-web-1': { ok: true, stdout: 'ok', exitCode: 0 },
        'sess-api-1': { ok: true, stdout: 'boom', exitCode: 1 },
      }),
      permissionEngine: new PermissionEngine(),
      permissionMode: 'auto',
      sessions: sessions.provider,
      runStore: store,
      runId: run.runId,
    },
    { command: 'uptime', targets: [WEB, API] },
  );

  const stored = store.getRun(run.runId);
  assert.equal(stored?.status, 'failed', 'a machine that failed fails the run');
  assert.equal(stored?.hosts[0].status, 'succeeded');
  assert.equal(stored?.hosts[1].status, 'failed');
  assert.equal(stored?.hosts[1].exitCode, 1);
});

test('the results come back in the order the machines were targeted', async () => {
  const sessions = makeSessions();
  const outcome = await executeFleetCommand(
    {
      bridge: makeBridge(),
      permissionEngine: new PermissionEngine({
        rules: [{ id: 'deny-api', behavior: 'deny', target: 'host:api-1' }],
      }),
      permissionMode: 'auto',
      sessions: sessions.provider,
    },
    { command: 'uptime', targets: [API, WEB] },
  );

  assert.deepEqual(outcome.results.map(result => result.hostId), ['api-1', 'web-1']);
  assert.equal(outcome.results[0].status, 'denied');
});

test('a preview reports the decision without spending the plan grant', () => {
  const grants = new InMemoryPlanGrantStore();
  const key = { planId: 'p1', stepId: 's1', invocationHash: 'h1' };
  grants.add(key);
  const engine = new PermissionEngine({ planGrants: grants });
  const deps = {
    permissionEngine: engine,
    permissionMode: 'auto' as const,
    planKeyFor: () => key,
  };

  const preview = previewFleetPermissions(deps, 'uptime', [WEB]);
  assert.equal(preview[0].decision.behavior, 'allow');
  assert.equal(preview[0].decision.source, 'plan-grant');
  assert.equal(grants.size, 1, 'the preview did not spend the grant');

  const spent = engine.evaluate(
    {
      toolName: 'terminal.execute',
      capabilityId: 'terminal.execute',
      args: { command: 'uptime' },
      hostId: WEB.hostId,
      plan: key,
    },
    'bypass',
  );
  assert.equal(spent.behavior, 'allow');
  assert.equal(grants.size, 0, 'the real evaluation spent the grant');
});
