/**
 * The executor: one window per machine, one turn inside it.
 *
 * What matters here is the pool's behaviour and the isolation of failures. A
 * machine that will not connect is that machine's problem and nobody else's,
 * and the run moves on. The windows stay open, so the executor never closes
 * anything — what it bounds is the work: at most five turns at a time.
 */

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  ARCHITECTURE_MAX_CONCURRENT_TURNS,
  architectureTargetsOf,
  executeArchitectureRun,
  type ArchitectureExecutorTarget,
} from './architectureExecutor';
import {
  _resetArchitectureWindowsForTests,
  getArchitectureWindows,
  registerArchitectureWindows,
} from './architectureWindowsStore';
import type { PlanStep } from '../../infrastructure/ai/harness/policy/planStore';
import type { Host } from '../../types';

const host = (id: string): Host => ({
  id,
  label: id,
  hostname: `10.0.0.${id.replace(/\D/g, '')}`,
  username: 'root',
  group: 'prod/web',
  tags: [],
  os: 'linux',
});

const target = (hostId: string): ArchitectureExecutorTarget => ({
  stepId: `arch-${hostId}`,
  hostId,
  hostLabel: hostId,
  hostname: `10.0.0.${hostId.replace(/\D/g, '')}`,
  unitName: 'Web',
  role: 'Frontend',
  requirements: [{ kind: 'software', name: 'nginx', version: '1.25' }],
});

/** A step as the plan store holds it. */
const step = (hostId: string, label: string): PlanStep => ({
  id: `arch-${hostId}`,
  title: label,
  dependsOn: [],
  status: 'approved',
  hosts: [hostId],
  hostLabels: { [hostId]: label },
  agent: {
    kind: 'architecture',
    unitId: 'web',
    unitName: 'Web',
    role: 'Frontend',
    requirements: ['nginx 1.25'],
  },
  invocation: {
    capabilityId: 'terminal.execute',
    args: {
      unitName: 'Web',
      role: 'Frontend',
      requirements: [{ kind: 'software', name: 'nginx', version: '1.25' }],
    },
    host: hostId,
  },
});

beforeEach(() => {
  _resetArchitectureWindowsForTests();
});

test('a step names the machine it is about', () => {
  const targets = architectureTargetsOf([step('h1', 'web-01')], [host('h1')]);

  assert.equal(targets.length, 1);
  assert.equal(targets[0].hostId, 'h1');
  assert.equal(targets[0].hostLabel, 'web-01');
  assert.equal(targets[0].hostname, '10.0.0.1');
  // The requirements come from the step, not from the declaration: the step
  // froze them at approval time.
  assert.deepEqual(targets[0].requirements, [{ kind: 'software', name: 'nginx', version: '1.25' }]);
});

test('a machine that is no longer in the vault is left out', () => {
  const targets = architectureTargetsOf([step('h1', 'web-01')], []);

  assert.deepEqual(targets, []);
});

test('every machine gets a window and a turn', async () => {
  const hosts = [host('h1'), host('h2')];
  registerArchitectureWindows('plan-1', hosts.map(entry => ({
    stepId: `arch-${entry.id}`,
    hostId: entry.id,
    hostLabel: entry.id,
    unitName: 'Web',
    role: 'Frontend',
    requirements: ['nginx 1.25'],
  })));

  const opened: string[] = [];
  const turned: string[] = [];
  const summary = await executeArchitectureRun(
    {
      planId: 'plan-1',
      machines: [target('h1'), target('h2')],
      hosts,
      signal: new AbortController().signal,
    },
    {
      openWindow: async entry => {
        opened.push(entry.id);
        return { sessionId: `session-${entry.id}` };
      },
      runTurn: async input => {
        turned.push(input.hostId);
        return { ok: true, message: `configured ${input.hostId}` };
      },
    },
  );

  assert.deepEqual(opened, ['h1', 'h2']);
  assert.deepEqual(turned.sort(), ['h1', 'h2']);
  assert.deepEqual(summary, { succeeded: 2, failed: 0, aborted: false });

  const tasks = getArchitectureWindows();
  assert.deepEqual(tasks.map(task => task.status), ['succeeded', 'succeeded']);
  // The window stays open: the operator reads what the agent did in it.
  assert.deepEqual(tasks.map(task => task.sessionId), ['session-h1', 'session-h2']);
  assert.deepEqual(tasks.map(task => task.lastMessage), ['configured h1', 'configured h2']);
});

test('the turn is told which machine it is working on', async () => {
  const hosts = [host('h1')];
  registerArchitectureWindows('plan-1', [{
    stepId: 'arch-h1', hostId: 'h1', hostLabel: 'web-01', unitName: 'Web', role: 'Frontend', requirements: [],
  }]);

  let seen: { hostId: string; planId: string; stepId: string; sessionId: string } | undefined;
  await executeArchitectureRun(
    { planId: 'plan-1', machines: [target('h1')], hosts, signal: new AbortController().signal },
    {
      openWindow: async () => ({ sessionId: 'session-h1' }),
      runTurn: async input => {
        seen = { hostId: input.hostId, planId: input.planId, stepId: input.stepId, sessionId: input.sessionId };
        return { ok: true, message: 'done' };
      },
    },
  );

  assert.deepEqual(seen, { hostId: 'h1', planId: 'plan-1', stepId: 'arch-h1', sessionId: 'session-h1' });
});

test('a machine that will not connect is that machine\'s problem alone', async () => {
  const hosts = [host('h1'), host('h2')];
  registerArchitectureWindows('plan-1', hosts.map(entry => ({
    stepId: `arch-${entry.id}`,
    hostId: entry.id,
    hostLabel: entry.id,
    unitName: 'Web',
    role: 'Frontend',
    requirements: [],
  })));

  const summary = await executeArchitectureRun(
    { planId: 'plan-1', machines: [target('h1'), target('h2')], hosts, signal: new AbortController().signal },
    {
      openWindow: async entry => (
        entry.id === 'h1'
          ? { error: 'The window for "h1" could not connect.' }
          : { sessionId: 'session-h2' }
      ),
      runTurn: async () => ({ ok: true, message: 'done' }),
    },
  );

  assert.deepEqual(summary, { succeeded: 1, failed: 1, aborted: false });
  const tasks = getArchitectureWindows();
  assert.equal(tasks.find(task => task.hostId === 'h1')?.status, 'failed');
  assert.equal(tasks.find(task => task.hostId === 'h1')?.lastMessage, 'The window for "h1" could not connect.');
  assert.equal(tasks.find(task => task.hostId === 'h2')?.status, 'succeeded');
});

test('a turn that fails is recorded against its machine', async () => {
  const hosts = [host('h1')];
  registerArchitectureWindows('plan-1', [{
    stepId: 'arch-h1', hostId: 'h1', hostLabel: 'web-01', unitName: 'Web', role: 'Frontend', requirements: [],
  }]);

  const summary = await executeArchitectureRun(
    { planId: 'plan-1', machines: [target('h1')], hosts, signal: new AbortController().signal },
    {
      openWindow: async () => ({ sessionId: 'session-h1' }),
      runTurn: async () => ({ ok: false, message: '', error: 'The package manager refused.' }),
    },
  );

  assert.deepEqual(summary, { succeeded: 0, failed: 1, aborted: false });
  const task = getArchitectureWindows()[0];
  assert.equal(task.status, 'failed');
  assert.equal(task.lastMessage, 'The package manager refused.');
});

test('at most five machines are worked on at once', async () => {
  const hosts = Array.from({ length: 12 }, (_, index) => host(`h${index + 1}`));
  registerArchitectureWindows('plan-1', hosts.map(entry => ({
    stepId: `arch-${entry.id}`,
    hostId: entry.id,
    hostLabel: entry.id,
    unitName: 'Web',
    role: 'Frontend',
    requirements: [],
  })));

  let live = 0;
  let peak = 0;
  await executeArchitectureRun(
    {
      planId: 'plan-1',
      machines: hosts.map(entry => target(entry.id)),
      hosts,
      signal: new AbortController().signal,
    },
    {
      openWindow: async () => ({ sessionId: 'session' }),
      runTurn: async () => {
        live += 1;
        peak = Math.max(peak, live);
        await new Promise(resolve => setTimeout(resolve, 5));
        live -= 1;
        return { ok: true, message: 'done' };
      },
    },
  );

  assert.ok(peak <= ARCHITECTURE_MAX_CONCURRENT_TURNS, `peak was ${peak}`);
  assert.ok(peak > 1, 'the machines should not be worked on one after another');
});

test('a run that was stopped before it began opens no window', async () => {
  const hosts = [host('h1')];
  registerArchitectureWindows('plan-1', [{
    stepId: 'arch-h1', hostId: 'h1', hostLabel: 'web-01', unitName: 'Web', role: 'Frontend', requirements: [],
  }]);

  const controller = new AbortController();
  controller.abort();
  const turned: string[] = [];
  const summary = await executeArchitectureRun(
    { planId: 'plan-1', machines: [target('h1')], hosts, signal: controller.signal },
    {
      openWindow: async () => ({ sessionId: 'session-h1' }),
      runTurn: async input => {
        turned.push(input.hostId);
        return { ok: true, message: 'done' };
      },
    },
  );

  assert.equal(summary.aborted, true);
  assert.deepEqual(turned, []);
  assert.equal(getArchitectureWindows()[0].status, 'failed');
});

test('a run that is stopped mid-way never starts a machine that was still waiting', async () => {
  // More machines than the pool runs at once, so the last one is still
  // waiting for a slot when the operator stops the run.
  const hosts = Array.from({ length: ARCHITECTURE_MAX_CONCURRENT_TURNS + 1 }, (_, index) => host(`h${index + 1}`));
  registerArchitectureWindows('plan-1', hosts.map(entry => ({
    stepId: `arch-${entry.id}`,
    hostId: entry.id,
    hostLabel: entry.id,
    unitName: 'Web',
    role: 'Frontend',
    requirements: [],
  })));

  const controller = new AbortController();
  const turned: string[] = [];
  const summary = await executeArchitectureRun(
    {
      planId: 'plan-1',
      machines: hosts.map(entry => target(entry.id)),
      hosts,
      signal: controller.signal,
    },
    {
      openWindow: async () => ({ sessionId: 'session' }),
      runTurn: async input => {
        turned.push(input.hostId);
        controller.abort();
        return { ok: true, message: 'done' };
      },
    },
  );

  assert.equal(summary.aborted, true);
  const waiting = hosts[hosts.length - 1].id;
  assert.ok(!turned.includes(waiting), 'the machine that was still waiting must not be started');
  assert.equal(getArchitectureWindows().find(task => task.hostId === waiting)?.status, 'failed');
});

test('without a registered opener the run says so instead of throwing', async () => {
  const hosts = [host('h1')];
  registerArchitectureWindows('plan-1', [{
    stepId: 'arch-h1', hostId: 'h1', hostLabel: 'web-01', unitName: 'Web', role: 'Frontend', requirements: [],
  }]);

  const summary = await executeArchitectureRun(
    { planId: 'plan-1', machines: [target('h1')], hosts, signal: new AbortController().signal },
    { runTurn: async () => ({ ok: true, message: 'done' }) },
  );

  assert.deepEqual(summary, { succeeded: 0, failed: 1, aborted: false });
  assert.equal(
    getArchitectureWindows()[0].lastMessage,
    'The app cannot open a window for a machine right now.',
  );
});
