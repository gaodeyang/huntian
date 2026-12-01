import test from 'node:test';
import assert from 'node:assert/strict';

import {
  buildMemoryInjectionQuery,
  resolveTurnMemoryHosts,
  toMemoryHost,
  type MemoryHostSession,
} from './turnHosts';

const WEB: MemoryHostSession = {
  sessionId: 'sess-web',
  hostId: 'h_web',
  hostname: 'web01',
  label: 'Web One',
  remoteIp: '10.0.0.21',
  remoteIpSource: 'ssh-connection',
  environment: 'prod',
};
const DB: MemoryHostSession = {
  sessionId: 'sess-db',
  hostId: 'h_db',
  hostname: 'db01',
  remoteIp: '10.0.0.22',
  remoteIpSource: 'ssh-connection',
  environment: 'prod',
};
const STAGING: MemoryHostSession = {
  sessionId: 'sess-staging',
  hostId: 'h_staging',
  hostname: 'stage01',
  remoteIp: '10.0.1.22',
  remoteIpSource: 'ssh-connection',
  environment: 'staging',
};

test('toMemoryHost copies the identity fields and defaults the IP to null', () => {
  assert.deepEqual(toMemoryHost(WEB), {
    sessionId: 'sess-web',
    hostId: 'h_web',
    hostname: 'web01',
    label: 'Web One',
    remoteIp: '10.0.0.21',
    remoteIpSource: 'ssh-connection',
    environment: 'prod',
  });
  assert.deepEqual(toMemoryHost({ sessionId: 'local-1' }), {
    sessionId: 'local-1',
    remoteIp: null,
    remoteIpSource: null,
  });
});

test('toMemoryHost keeps the ungrouped environment, which is not the absence of one', () => {
  const orphan = toMemoryHost({ sessionId: 'sess-orphan', environment: '' });
  assert.equal(orphan.environment, '');
  assert.equal('environment' in orphan, true);
  // A session that names no environment at all leaves the field out.
  assert.equal('environment' in toMemoryHost({ sessionId: 'sess-bare' }), false);
});

test('a single session resolves to that host regardless of the active set', () => {
  assert.deepEqual(resolveTurnMemoryHosts([WEB], []), [toMemoryHost(WEB)]);
  assert.deepEqual(resolveTurnMemoryHosts([WEB], ['something-else']), [toMemoryHost(WEB)]);
});

test('a multi-host turn narrows to the one active session', () => {
  assert.deepEqual(resolveTurnMemoryHosts([WEB, DB], ['sess-db']), [toMemoryHost(DB)]);
});

test('a multi-host turn stays ambiguous unless exactly one id matches', () => {
  // No active hosts: every session stays a candidate.
  assert.deepEqual(resolveTurnMemoryHosts([WEB, DB], []).length, 2);
  // Two active hosts: never guess.
  assert.deepEqual(resolveTurnMemoryHosts([WEB, DB], ['sess-web', 'sess-db']).length, 2);
  // One active id, but it matches no open session.
  assert.deepEqual(resolveTurnMemoryHosts([WEB, DB], ['sess-gone']).length, 2);
  // No sessions at all.
  assert.deepEqual(resolveTurnMemoryHosts([], ['sess-web']), []);
});

test('the injection query is built only for a turn resolved to one host', () => {
  assert.deepEqual(buildMemoryInjectionQuery([]), {});
  assert.deepEqual(buildMemoryInjectionQuery([toMemoryHost(WEB), toMemoryHost(DB)]), { environment: 'prod' });
  assert.deepEqual(buildMemoryInjectionQuery([toMemoryHost(WEB)]), {
    serverIp: '10.0.0.21',
    hostname: 'web01',
    hostId: 'h_web',
    environment: 'prod',
  });
});

test('a turn that spans two environments names no environment', () => {
  // The environment layer is shared by every machine of one environment, so
  // a turn that crosses two of them must not be offered either one's layer.
  assert.deepEqual(buildMemoryInjectionQuery([toMemoryHost(WEB), toMemoryHost(STAGING)]), {});
});

test('the injection query omits hints the host does not have', () => {
  const local = toMemoryHost({ sessionId: 'local-1', hostname: 'my-laptop' });
  assert.deepEqual(buildMemoryInjectionQuery([local]), { hostname: 'my-laptop' });
  assert.deepEqual(buildMemoryInjectionQuery([toMemoryHost({ sessionId: 'bare' })]), {});
});
