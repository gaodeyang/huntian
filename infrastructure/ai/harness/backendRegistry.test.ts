import test from 'node:test';
import assert from 'node:assert/strict';

import {
  getBackendDescriptor,
  getBuiltinAgentIds,
  getBuiltinAgents,
  getDescriptorForAgentId,
  isBuiltinAgentId,
} from './backendRegistry';

test('every backend has a descriptor with consistent identity', () => {
  for (const backend of ['catty', 'policy-ops', 'external-sdk'] as const) {
    const descriptor = getBackendDescriptor(backend);
    assert.equal(descriptor.backend, backend);
  }
});

test('builtin agents resolve by agentId and keep the transitional order', () => {
  assert.deepEqual(getBuiltinAgentIds(), ['catty', 'huntian']);
  assert.equal(isBuiltinAgentId('catty'), true);
  assert.equal(isBuiltinAgentId('huntian'), true);
  assert.equal(isBuiltinAgentId('discovered_codex'), false);
  assert.equal(getDescriptorForAgentId('huntian')?.backend, 'policy-ops');
  assert.equal(getDescriptorForAgentId('catty')?.backend, 'catty');
  assert.equal(getDescriptorForAgentId('nope'), undefined);
});

test('builtin descriptors own the model call and merge the user goal', () => {
  for (const descriptor of getBuiltinAgents()) {
    assert.equal(descriptor.ownsModelCall, true);
    assert.equal(descriptor.supportsTools, true);
    assert.equal(descriptor.supportsApproval, true);
    assert.equal(descriptor.mergesUserGoal, true);
    assert.equal(descriptor.scopedSecretRedaction, true);
    assert.equal(descriptor.isExternalAgent, false);
    assert.ok(descriptor.displayName);
    assert.ok(descriptor.label);
  }
});

test('external-sdk descriptor keeps delegation traits', () => {
  const descriptor = getBackendDescriptor('external-sdk');
  assert.equal(descriptor.ownsModelCall, false);
  assert.equal(descriptor.supportsTools, false);
  assert.equal(descriptor.isExternalAgent, true);
  assert.equal(descriptor.agentId, undefined);
});

test('huntian descriptor carries the product identity', () => {
  const descriptor = getDescriptorForAgentId('huntian');
  assert.equal(descriptor?.displayName, '混天 huntian-AI');
  assert.equal(descriptor?.label, 'policy-ops');
});
