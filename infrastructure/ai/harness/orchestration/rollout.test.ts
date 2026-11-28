import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_ROLLOUT_BATCH_SIZE,
  MAX_ROLLOUT_BATCH_SIZE,
  clampBatchSize,
  describeRollout,
  planRolloutBatches,
  validateRolloutShape,
  validateRolloutTargets,
} from './rollout';
import type { RolloutPolicy } from '../policy/planStore';

const HOSTS = ['h1', 'h2', 'h3', 'h4', 'h5'];

function batch(overrides: Partial<RolloutPolicy> = {}): RolloutPolicy {
  return { strategy: 'batch', batchSize: 2, onFailure: 'pause', ...overrides };
}

// --- batch layout -------------------------------------------------------------------

test('a step with no hosts yields one empty batch so the invocation still runs', () => {
  assert.deepEqual(planRolloutBatches([], batch()), [{ index: 0, hosts: [], canary: false }]);
});

test('no rollout policy puts every host in a single batch', () => {
  assert.deepEqual(planRolloutBatches(HOSTS), [{ index: 0, hosts: HOSTS, canary: false }]);
  assert.deepEqual(
    planRolloutBatches(HOSTS, { strategy: 'all', onFailure: 'pause' }),
    [{ index: 0, hosts: HOSTS, canary: false }],
  );
});

test('the canary is pulled out into a leading batch and the rest follow in chunks', () => {
  const batches = planRolloutBatches(HOSTS, batch({ canaryHosts: ['h1'] }));
  assert.deepEqual(batches, [
    { index: 0, hosts: ['h1'], canary: true },
    { index: 1, hosts: ['h2', 'h3'], canary: false },
    { index: 2, hosts: ['h4', 'h5'], canary: false },
  ]);
});

test('every host appears exactly once across the batches', () => {
  const batches = planRolloutBatches(HOSTS, batch({ batchSize: 3, canaryHosts: ['h2', 'h4'] }));
  assert.deepEqual(batches.flatMap(entry => entry.hosts).sort(), [...HOSTS].sort());
});

test('a ragged tail keeps its own batch and indices stay contiguous', () => {
  const batches = planRolloutBatches(HOSTS, batch({ batchSize: 3 }));
  assert.deepEqual(batches.map(entry => entry.hosts), [['h1', 'h2', 'h3'], ['h4', 'h5']]);
  assert.deepEqual(batches.map(entry => entry.index), [0, 1]);
});

test('a canary that is not in the host list produces no canary batch', () => {
  const batches = planRolloutBatches(HOSTS, batch({ canaryHosts: ['nope'] }));
  assert.equal(batches.some(entry => entry.canary), false);
  assert.equal(batches.flatMap(entry => entry.hosts).length, HOSTS.length);
});

test('clampBatchSize keeps the size inside the supported window', () => {
  assert.equal(clampBatchSize(undefined), DEFAULT_ROLLOUT_BATCH_SIZE);
  assert.equal(clampBatchSize(Number.NaN), DEFAULT_ROLLOUT_BATCH_SIZE);
  assert.equal(clampBatchSize(0), 1);
  assert.equal(clampBatchSize(-4), 1);
  assert.equal(clampBatchSize(2.9), 2);
  assert.equal(clampBatchSize(10_000), MAX_ROLLOUT_BATCH_SIZE);
});

// --- validation -----------------------------------------------------------------------

test('validateRolloutShape accepts a well-formed batch policy', () => {
  assert.deepEqual(validateRolloutShape('s1', batch({ healthCheck: { kind: 'command', command: 'true' } })), []);
  assert.deepEqual(validateRolloutShape('s1', { strategy: 'all', onFailure: 'continue' }), []);
});

test('validateRolloutShape rejects a bad strategy, batch size or failure policy', () => {
  assert.match(
    validateRolloutShape('s1', { strategy: 'canary', onFailure: 'pause' } as never).join('\n'),
    /rollout\.strategy must be "all" or "batch"/,
  );
  assert.match(
    validateRolloutShape('s1', { strategy: 'batch', onFailure: 'pause' }).join('\n'),
    /rollout\.batchSize must be an integer between 1 and 64/,
  );
  assert.match(
    validateRolloutShape('s1', { strategy: 'batch', batchSize: 65, onFailure: 'pause' }).join('\n'),
    /rollout\.batchSize must be an integer between 1 and 64/,
  );
  assert.match(
    validateRolloutShape('s1', { strategy: 'all', onFailure: 'yolo' } as never).join('\n'),
    /rollout\.onFailure must be "pause", "rollback" or "continue"/,
  );
});

test('validateRolloutShape rejects a malformed health check', () => {
  assert.match(
    validateRolloutShape('s1', batch({ healthCheck: { kind: 'vibes' } as never })).join('\n'),
    /healthCheck\.kind must be/,
  );
  assert.match(
    validateRolloutShape('s1', batch({ healthCheck: { kind: 'command', command: '  ' } })).join('\n'),
    /healthCheck\.command is required/,
  );
  assert.match(
    validateRolloutShape('s1', batch({ healthCheck: { kind: 'exit-code', timeoutMs: 0 } })).join('\n'),
    /healthCheck\.timeoutMs must be a positive integer/,
  );
});

test('validateRolloutTargets rejects a canary outside the resolved host list', () => {
  assert.deepEqual(validateRolloutTargets('s1', batch({ canaryHosts: ['h1'] }), HOSTS), []);
  assert.deepEqual(
    validateRolloutTargets('s1', batch({ canaryHosts: ['h9'] }), HOSTS),
    ['Step s1: canary host "h9" is not one of the step\'s hosts.'],
  );
});

// --- the one-liner the card and the tool summary share ---------------------------------

test('describeRollout names the fleet, the canary, the batches and the gate', () => {
  const text = describeRollout(
    HOSTS,
    batch({ canaryHosts: ['h1'], healthCheck: { kind: 'command', command: 'curl -sf localhost/health' } }),
  );
  assert.equal(
    text,
    '5 host(s) · canary h1 · 3 batch(es) of <=2 · gate between batches: command `curl -sf localhost/health` · on failure: pause',
  );
});

test('describeRollout renders an ask gate and an all-at-once strategy', () => {
  assert.match(
    describeRollout(HOSTS, { strategy: 'all', onFailure: 'rollback', healthCheck: { kind: 'ask' } })!,
    /5 host\(s\) · all at once · gate between batches: user confirmation · on failure: rollback/,
  );
});

test('describeRollout names hosts through the label map, planning on ids', () => {
  const text = describeRollout(
    ['id-1', 'id-2'],
    batch({ batchSize: 1, canaryHosts: ['id-1'] }),
    host => ({ 'id-1': 'web-01', 'id-2': 'web-02' }[host] ?? host),
  );
  assert.match(text!, /canary web-01/);
});

test('describeRollout is undefined without a rollout policy', () => {
  assert.equal(describeRollout(HOSTS), undefined);
});
