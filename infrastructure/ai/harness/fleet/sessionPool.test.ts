import test from 'node:test';
import assert from 'node:assert/strict';

import type { FleetHostSource, FleetOpenSession } from './hostSource';
import { FleetSessionPool } from './sessionPool';
import type { FleetTarget } from './types';

const TARGET: FleetTarget = { hostId: 'h1', hostname: '10.0.0.10', label: 'web-1', groupPath: 'prod/web' };

interface FakeBridge {
  startSSHSession: (options: HuntianSSHOptions) => Promise<string>;
  closeSession: (sessionId: string) => void | Promise<void>;
  opened: HuntianSSHOptions[];
  closed: string[];
  inFlight: number;
  peakInFlight: number;
}

function makeBridge(
  dial: (options: HuntianSSHOptions) => Promise<string> = async () => 'sess-1',
): FakeBridge {
  const bridge: FakeBridge = {
    opened: [],
    closed: [],
    inFlight: 0,
    peakInFlight: 0,
    async startSSHSession(options) {
      bridge.opened.push(options);
      bridge.inFlight += 1;
      bridge.peakInFlight = Math.max(bridge.peakInFlight, bridge.inFlight);
      try {
        return await dial(options);
      } finally {
        bridge.inFlight -= 1;
      }
    },
    closeSession(sessionId) {
      bridge.closed.push(sessionId);
    },
  };
  return bridge;
}

function makeHostSource(options: {
  hosts?: string[];
  openSessions?: Record<string, FleetOpenSession>;
  requiresInteraction?: string[];
  credentialError?: string;
} = {}): FleetHostSource {
  const hosts = options.hosts ?? ['h1'];
  const requiresInteraction = options.requiresInteraction ?? [];
  return {
    resolveHost(target) {
      if (!hosts.includes(target.hostId)) {
        return { ok: false, reason: 'unknown-host', message: `Unknown host "${target.hostId}".` };
      }
      if (options.credentialError) {
        return { ok: false, reason: 'credentials', message: options.credentialError };
      }
      return {
        ok: true,
        host: {
          hostId: target.hostId,
          hostname: target.hostname,
          label: target.label,
          ...(target.groupPath ? { groupPath: target.groupPath } : {}),
          sessionOptions: { hostname: target.hostname, username: 'root' },
          requiresInteraction: requiresInteraction.includes(target.hostId),
        },
      };
    },
    findOpenSession(hostId) {
      return options.openSessions?.[hostId];
    },
  };
}

test('an already open session is reused instead of dialing a second one', async () => {
  const bridge = makeBridge();
  const pool = new FleetSessionPool({
    bridge,
    hostSource: makeHostSource({
      openSessions: { h1: { sessionId: 'user-session', hostId: 'h1', hostname: '10.0.0.10', label: 'web-1' } },
    }),
  });

  const result = await pool.acquire(TARGET);
  if (result.ok === false) assert.fail(result.message);
  assert.equal(result.session.sessionId, 'user-session');
  assert.equal(result.session.owned, false);
  assert.equal(bridge.opened.length, 0, 'no second connection was opened');

  // The fleet never closes a session it did not open.
  await pool.releaseAll();
  assert.deepEqual(bridge.closed, []);
});

test('a pooled session is owned by the pool and closed on release', async () => {
  const bridge = makeBridge(async () => 'pooled-1');
  const pool = new FleetSessionPool({ bridge, hostSource: makeHostSource() });

  const result = await pool.acquire(TARGET);
  if (result.ok === false) assert.fail(result.message);
  assert.equal(result.session.sessionId, 'pooled-1');
  assert.equal(result.session.owned, true);
  assert.equal(bridge.opened.length, 1);

  await pool.releaseAll();
  assert.deepEqual(bridge.closed, ['pooled-1']);
});

test('the dial runs unattended so an unknown host key fails instead of prompting', async () => {
  const bridge = makeBridge();
  const pool = new FleetSessionPool({ bridge, hostSource: makeHostSource() });
  await pool.acquire(TARGET);
  assert.equal(bridge.opened[0].hostKeyUnattended, true);
});

test('a host that needs an interactive prompt is refused', async () => {
  const bridge = makeBridge();
  const pool = new FleetSessionPool({
    bridge,
    hostSource: makeHostSource({ requiresInteraction: ['h1'] }),
  });

  const result = await pool.acquire(TARGET);
  assert.equal(result.ok, false);
  if (result.ok !== false) assert.fail();
  assert.equal(result.reason, 'auth-required');
  assert.equal(bridge.opened.length, 0);
});

test('an unknown host and an undecryptable credential are reported apart', async () => {
  const bridge = makeBridge();
  const pool = new FleetSessionPool({ bridge, hostSource: makeHostSource({ hosts: [] }) });
  const unknown = await pool.acquire(TARGET);
  assert.equal(unknown.ok, false);
  if (unknown.ok !== false) assert.fail();
  assert.equal(unknown.reason, 'unknown-host');

  const credentialPool = new FleetSessionPool({
    bridge,
    hostSource: makeHostSource({ credentialError: 'Saved credentials cannot be decrypted on this device.' }),
  });
  const credentials = await credentialPool.acquire(TARGET);
  assert.equal(credentials.ok, false);
  if (credentials.ok !== false) assert.fail();
  assert.equal(credentials.reason, 'error');
  assert.match(credentials.message, /cannot be decrypted/);
});

test('a failed dial is reported as unreachable and does not break the batch', async () => {
  const bridge = makeBridge(async () => { throw new Error('ECONNREFUSED'); });
  const pool = new FleetSessionPool({ bridge, hostSource: makeHostSource() });

  const result = await pool.acquire(TARGET);
  assert.equal(result.ok, false);
  if (result.ok !== false) assert.fail();
  assert.equal(result.reason, 'unreachable');
  assert.match(result.message, /ECONNREFUSED/);
});

test('a dial that times out is reported and its late session is closed', async () => {
  let resolveDial: ((sessionId: string) => void) | undefined;
  const bridge = makeBridge(() => new Promise<string>((resolve) => { resolveDial = resolve; }));
  const pool = new FleetSessionPool({
    bridge,
    hostSource: makeHostSource(),
    connectTimeoutMs: 10,
  });

  const result = await pool.acquire(TARGET);
  assert.equal(result.ok, false);
  if (result.ok !== false) assert.fail();
  assert.equal(result.reason, 'timeout');

  // The dial lands after the timeout — the pool must not leak the session.
  resolveDial?.('late-session');
  await new Promise(resolve => setTimeout(resolve, 10));
  assert.deepEqual(bridge.closed, ['late-session']);
});

test('the pool caps how many dials run at the same time', async () => {
  let inFlight = 0;
  let peak = 0;
  const bridge = makeBridge(async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise(resolve => setTimeout(resolve, 5));
    inFlight -= 1;
    return 'sess';
  });
  const pool = new FleetSessionPool({
    bridge,
    hostSource: makeHostSource({ hosts: ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'] }),
    maxConcurrency: 2,
  });

  await Promise.all(
    ['h1', 'h2', 'h3', 'h4', 'h5', 'h6'].map(id => pool.acquire({ hostId: id, hostname: id, label: id })),
  );
  assert.equal(peak, 2);
});

test('the same host is dialed once and the handle is reused', async () => {
  const bridge = makeBridge(async () => 'sess-1');
  const pool = new FleetSessionPool({ bridge, hostSource: makeHostSource() });

  const first = await pool.acquire(TARGET);
  const second = await pool.acquire(TARGET);
  assert.equal(first.ok && second.ok, true);
  assert.equal(bridge.opened.length, 1);
  if (first.ok === false || second.ok === false) assert.fail();
  assert.equal(first.session.sessionId, second.session.sessionId);
});
