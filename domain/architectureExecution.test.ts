/**
 * What an architecture run asks of the agent, and what it is allowed to do.
 *
 * Two things are worth pinning here. The prompt: it must state the
 * expectation and must not tell the agent how to meet it, because the whole
 * point of a declaration is that the operator wrote the *what*. And the scope:
 * it must name one machine and a short list of capabilities, because it is the
 * whole of the authority an unattended turn has.
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ARCHITECTURE_EXECUTION_CAPABILITIES,
  buildArchitectureExecutionPrompt,
  buildArchitectureExecutionScope,
  extractArchitectureReport,
} from './architectureExecution';

const REQUIREMENTS = [
  { kind: 'software' as const, name: 'nginx', version: '1.25' },
  { kind: 'service' as const, name: 'nginx', state: 'running' as const },
  { kind: 'port' as const, port: 443, protocol: 'tcp' as const },
];

test('the scope names one machine and the capabilities it may use', () => {
  const scope = buildArchitectureExecutionScope({
    planId: 'plan-1',
    stepId: 'arch-h1',
    hostId: 'h1',
  });

  assert.equal(scope.planId, 'plan-1');
  assert.equal(scope.stepId, 'arch-h1');
  assert.equal(scope.hostId, 'h1');
  assert.deepEqual([...scope.capabilityIds], [...ARCHITECTURE_EXECUTION_CAPABILITIES]);
});

test('the scope can be narrowed to fewer capabilities', () => {
  const scope = buildArchitectureExecutionScope({
    planId: 'plan-1',
    stepId: 'arch-h1',
    hostId: 'h1',
    capabilityIds: ['terminal.execute'],
  });

  assert.deepEqual([...scope.capabilityIds], ['terminal.execute']);
});

test('the capabilities are the ones a machine can be configured with', () => {
  // A capability that reaches another machine or the vault is not one a card
  // can authorise, so it may not be on the list.
  assert.ok(ARCHITECTURE_EXECUTION_CAPABILITIES.includes('terminal.execute'));
  assert.ok(ARCHITECTURE_EXECUTION_CAPABILITIES.includes('sftp.write'));
  assert.ok(!ARCHITECTURE_EXECUTION_CAPABILITIES.some(id => id.startsWith('vault.')));
  assert.ok(!ARCHITECTURE_EXECUTION_CAPABILITIES.some(id => id.startsWith('portforward')));
  // Deleting a file is not something satisfying an expectation ever needs.
  assert.ok(!ARCHITECTURE_EXECUTION_CAPABILITIES.includes('sftp.delete'));
  assert.ok(!ARCHITECTURE_EXECUTION_CAPABILITIES.includes('sftp.rename'));
});

test('the prompt states the expectation and names the machine', () => {
  const prompt = buildArchitectureExecutionPrompt({
    hostLabel: 'web-01',
    hostname: '10.0.0.1',
    unitName: 'Web',
    role: 'Frontend',
    requirements: REQUIREMENTS,
  });

  assert.match(prompt, /web-01 \(10\.0\.0\.1\)/);
  assert.match(prompt, /Business: Web/);
  assert.match(prompt, /Role: Frontend/);
  assert.match(prompt, /- nginx 1\.25/);
  assert.match(prompt, /- nginx \(running\)/);
  assert.match(prompt, /- 443\/tcp/);
});

test('the prompt says the agent has to look before and after', () => {
  const prompt = buildArchitectureExecutionPrompt({
    hostLabel: 'web-01',
    hostname: '10.0.0.1',
    unitName: 'Web',
    role: 'Frontend',
    requirements: REQUIREMENTS,
  });

  assert.match(prompt, /Look at what the machine actually has before you change anything/);
  assert.match(prompt, /Never report a requirement as met that you did not see met/);
});

test('the prompt carries the operator\'s goal when there is one', () => {
  const prompt = buildArchitectureExecutionPrompt({
    hostLabel: 'web-01',
    hostname: '10.0.0.1',
    unitName: 'Web',
    role: 'Frontend',
    requirements: REQUIREMENTS,
    goal: 'Bring the web tier up',
  });

  assert.match(prompt, /Goal: Bring the web tier up/);
});

test('the prompt does not tell the agent how to meet the expectation', () => {
  // The declaration says what; how is the agent's to work out. A prompt that
  // prescribed the commands would turn an architecture run into a rollout.
  const prompt = buildArchitectureExecutionPrompt({
    hostLabel: 'web-01',
    hostname: '10.0.0.1',
    unitName: 'Web',
    role: 'Frontend',
    requirements: REQUIREMENTS,
  });

  assert.ok(!/apt(-get)?\s+install|yum\s+install|systemctl\s+start/i.test(prompt));
});

test('the report drops the reasoning a provider delivered inline', () => {
  const report = extractArchitectureReport(
    '<think>the mirror is unreachable, so I will build from source</think>'
    + 'I built nginx 1.25 from source and it is running on port 80.',
  );

  assert.equal(report, 'I built nginx 1.25 from source and it is running on port 80.');
});

test('the report keeps an answer that has no reasoning around it', () => {
  const report = extractArchitectureReport('  nginx 1.25 is installed and running.  ');

  assert.equal(report, 'nginx 1.25 is installed and running.');
});

test('the report drops a trace that was cut off before it ended', () => {
  // Half a thought is worse to show the operator than none.
  const report = extractArchitectureReport('<think>I was checking the repo list and th');

  assert.equal(report, '');
});

test('the report keeps the answer that follows an unterminated trace', () => {
  const report = extractArchitectureReport('<think>still thinking</think>nginx is running.');

  assert.equal(report, 'nginx is running.');
});
