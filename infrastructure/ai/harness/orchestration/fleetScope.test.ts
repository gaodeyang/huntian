import test from 'node:test';
import assert from 'node:assert/strict';

import { createFleetSessionScope } from './fleetScope';
import type { FleetSessionHandle, FleetSessionProvider } from '../fleet/sessionPool';

function openSession(overrides: Partial<{ sessionId: string; hostId: string; hostname: string; label: string; connected: boolean }> = {}) {
  return {
    sessionId: 'tab-1',
    hostId: 'host-1',
    hostname: '10.0.0.1',
    label: 'web-01',
    connected: true,
    ...overrides,
  };
}

function fakePool(options: {
  acquire?: (host: string) => { sessionId: string; hostId: string; hostname: string; label: string; owned: boolean } | { error: string };
  released?: number;
} = {}) {
  const state = { released: 0, acquired: [] as string[] };
  const provider: FleetSessionProvider = {
    acquire: async (target) => {
      state.acquired.push(target.hostId);
      const result = options.acquire?.(target.hostId)
        ?? { sessionId: `fleet-${target.hostId}`, hostId: target.hostId, hostname: target.hostId, label: target.hostId, owned: true };
      if ('error' in result) return { ok: false, reason: 'unreachable', message: result.error };
      return { ok: true, session: result };
    },
    releaseAll: async () => {
      state.released += 1;
    },
  };
  return { provider, state };
}

// --- which session a machine is reached on ---------------------------------------

test('an already-open session wins — the rollout does not dial a second one', async () => {
  const { provider, state } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [openSession()],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  const resolution = await scope.resolve('10.0.0.1');

  assert.equal(resolution.sessionId, 'tab-1');
  assert.deepEqual(state.acquired, []);
});

test('a machine by label, hostname, host id or session id finds the open session', async () => {
  for (const key of ['web-01', '10.0.0.1', 'host-1', 'tab-1']) {
    const { provider } = fakePool();
    const scope = createFleetSessionScope({
      openSessions: () => [openSession()],
      pool: () => provider,
      signal: new AbortController().signal,
    });
    const resolution = await scope.resolve(key);
    assert.equal(resolution.sessionId, 'tab-1', key);
  }
});

test('ambiguous labels cannot silently select a target; exact IDs take priority', async () => {
  const scope = createFleetSessionScope({
    openSessions: () => [openSession({ label: 'host-2' }), openSession({ sessionId: 'tab-2', hostId: 'host-2', label: 'host-2' })],
    pool: () => undefined, signal: new AbortController().signal,
  });
  assert.equal((await scope.resolve('host-2')).sessionId, 'tab-2');
  assert.match((await scope.resolve('10.0.0.1')).error ?? '', /ambiguous/i);
  assert.equal((await scope.resolve('tab-2')).hostId, 'host-2');
});

test('a disconnected session is a host failure, not a silent dial', async () => {
  const { provider, state } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [openSession({ connected: false })],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  const resolution = await scope.resolve('web-01');

  assert.match(resolution.error ?? '', /disconnected/);
  assert.deepEqual(state.acquired, []);
});

test('a machine nobody has open is dialed headlessly', async () => {
  const { provider, state } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  const resolution = await scope.resolve('web-02');

  assert.equal(resolution.sessionId, 'fleet-web-02');
  assert.deepEqual(state.acquired, ['web-02']);
});

test('a machine that cannot be dialled is a host failure, not an abort', async () => {
  const { provider } = fakePool({
    acquire: host => ({ error: `Could not connect to "${host}"` }),
  });
  const scope = createFleetSessionScope({
    openSessions: () => [],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  const resolution = await scope.resolve('web-02');

  assert.match(resolution.error ?? '', /Could not connect/);
});

test('without a pool only the open sessions are reachable', async () => {
  const scope = createFleetSessionScope({
    openSessions: () => [openSession()],
    pool: () => undefined,
    signal: new AbortController().signal,
  });

  const resolution = await scope.resolve('web-02');

  assert.match(resolution.error ?? '', /no open terminal session/);
});

// --- the scope grows with the rollout ---------------------------------------------

test('a dialed session joins the scope, so the executor will accept it', async () => {
  const { provider } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [openSession()],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  assert.deepEqual(scope.sessions().map(session => session.sessionId), ['tab-1']);

  await scope.resolve('web-02');

  // The headless machine is now addressable; without this the executor would
  // refuse the call as out of scope.
  assert.deepEqual(scope.sessions().map(session => session.sessionId), ['tab-1', 'fleet-web-02']);
  const dialed = scope.sessions()[1];
  assert.equal(dialed.hostId, 'web-02');
  assert.equal(dialed.connected, true);
  assert.equal(dialed.protocol, 'ssh');
});

test('dialedSessions names only the rollout\'s own connections', async () => {
  const { provider } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [openSession()],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  await scope.resolve('web-02');

  // The chat's turn already has its own session list; adding the user's
  // sessions again would widen the scope the turn was given.
  assert.deepEqual(scope.dialedSessions().map(session => session.sessionId), ['fleet-web-02']);
});

// --- release -----------------------------------------------------------------------

test('releasing closes what the rollout dialed and nothing else', async () => {
  const { provider, state } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [openSession()],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  await scope.resolve('web-02');
  await scope.releaseAll();

  assert.equal(state.released, 1);
  assert.deepEqual(scope.sessions().map(session => session.sessionId), ['tab-1']);
});

test('a scope that never dialed does not close the pool', async () => {
  const { provider, state } = fakePool();
  const scope = createFleetSessionScope({
    openSessions: () => [openSession()],
    pool: () => provider,
    signal: new AbortController().signal,
  });

  await scope.releaseAll();

  assert.equal(state.released, 1);
  assert.equal(state.acquired.length, 0);
});

test('the pool is created once, so the scope releases what it opened', async () => {
  const handles: FleetSessionHandle[] = [];
  let created = 0;
  const scope = createFleetSessionScope({
    openSessions: () => [],
    pool: () => {
      created += 1;
      return {
        acquire: async target => {
          const handle: FleetSessionHandle = {
            sessionId: `fleet-${target.hostId}`,
            hostId: target.hostId,
            hostname: target.hostId,
            label: target.hostId,
            owned: true,
          };
          handles.push(handle);
          return { ok: true, session: handle };
        },
        releaseAll: async () => { handles.length = 0; },
      };
    },
    signal: new AbortController().signal,
  });

  await scope.resolve('web-01');
  await scope.resolve('web-02');
  await scope.releaseAll();

  assert.equal(created, 1);
  assert.deepEqual(handles, []);
});
