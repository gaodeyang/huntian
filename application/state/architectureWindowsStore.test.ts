/**
 * The registry of the machines an architecture run is configuring.
 *
 * The registry is what the terminal pane reads, so what matters here is that a
 * machine's window finds the machine's state without the executor having to
 * say anything, and that a stale machine from an earlier run does not keep a
 * window busy.
 */

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetArchitectureWindowsForTests,
  bindArchitectureWindowSession,
  clearArchitectureWindows,
  getArchitectureWindows,
  registerArchitectureWindows,
  setArchitectureWindowStatus,
  subscribeArchitectureWindows,
  type ArchitectureWindowSeed,
} from './architectureWindowsStore';

function seed(hostId: string): ArchitectureWindowSeed {
  return {
    stepId: `arch-${hostId}`,
    hostId,
    hostLabel: `${hostId}-label`,
    unitName: 'Web',
    role: 'Frontend',
    requirements: ['nginx 1.25', 'nginx (running)'],
  };
}

beforeEach(() => {
  _resetArchitectureWindowsForTests();
});

test('an approved machine is waiting for its window, with what it is expected to have', () => {
  registerArchitectureWindows('plan-1', [seed('h1')], 1000);

  const tasks = getArchitectureWindows();
  assert.equal(tasks.length, 1);
  const task = tasks[0];
  assert.equal(task.planId, 'plan-1');
  assert.equal(task.stepId, 'arch-h1');
  assert.equal(task.hostLabel, 'h1-label');
  assert.equal(task.unitName, 'Web');
  assert.equal(task.role, 'Frontend');
  assert.deepEqual(task.requirements, ['nginx 1.25', 'nginx (running)']);
  // The machine is approved, but nothing has happened to it yet.
  assert.equal(task.status, 'approved');
  assert.equal(task.sessionId, null);
  assert.equal(task.lastMessage, null);
  assert.equal(task.updatedAt, 1000);
});

test('the requirements are copied, so a later edit cannot reach into the registry', () => {
  const requirements = ['nginx 1.25'];
  registerArchitectureWindows('plan-1', [{ ...seed('h1'), requirements }]);

  requirements.push('nginx (running)');
  assert.deepEqual(getArchitectureWindows()[0].requirements, ['nginx 1.25']);
});

test('a new plan replaces the machines of the previous one', () => {
  registerArchitectureWindows('plan-1', [seed('h1'), seed('h2')]);
  registerArchitectureWindows('plan-2', [seed('h3')]);

  const tasks = getArchitectureWindows();
  assert.deepEqual(tasks.map(task => task.hostId), ['h3']);
  assert.equal(tasks[0].planId, 'plan-2');
});

test('a window binds to its machine, and the binding is what the executor wrote', () => {
  registerArchitectureWindows('plan-1', [seed('h1')]);
  bindArchitectureWindowSession('h1', 'session-9');

  const task = getArchitectureWindows()[0];
  assert.equal(task.sessionId, 'session-9');
  // Binding a window is not progress: the machine is still waiting for it.
  assert.equal(task.status, 'approved');
});

test('binding an unknown machine does nothing', () => {
  registerArchitectureWindows('plan-1', [seed('h1')]);
  bindArchitectureWindowSession('h9', 'session-9');

  assert.equal(getArchitectureWindows().length, 1);
  assert.equal(getArchitectureWindows()[0].sessionId, null);
});

test('the agent\'s own sentence is kept verbatim', () => {
  registerArchitectureWindows('plan-1', [seed('h1')]);
  setArchitectureWindowStatus('h1', 'running');
  setArchitectureWindowStatus('h1', 'succeeded', 'nginx 1.25 is running and answering on 443');

  const task = getArchitectureWindows()[0];
  assert.equal(task.status, 'succeeded');
  assert.equal(task.lastMessage, 'nginx 1.25 is running and answering on 443');
});

test('a message is only replaced when there is a new one', () => {
  registerArchitectureWindows('plan-1', [seed('h1')]);
  setArchitectureWindowStatus('h1', 'running', 'installing nginx');
  setArchitectureWindowStatus('h1', 'failed');

  const task = getArchitectureWindows()[0];
  assert.equal(task.status, 'failed');
  assert.equal(task.lastMessage, 'installing nginx');
});

test('clearing the running plan drops its machines', () => {
  registerArchitectureWindows('plan-1', [seed('h1'), seed('h2')]);
  clearArchitectureWindows('plan-1');

  assert.deepEqual(getArchitectureWindows(), []);
});

test('clearing a plan that is not running leaves the running one alone', () => {
  registerArchitectureWindows('plan-1', [seed('h1')]);
  clearArchitectureWindows('plan-2');

  assert.deepEqual(getArchitectureWindows().map(task => task.hostId), ['h1']);
});

test('a subscriber hears about every change, and stops hearing after unsubscribing', () => {
  let heard = 0;
  const unsubscribe = subscribeArchitectureWindows(() => { heard += 1; });

  registerArchitectureWindows('plan-1', [seed('h1')]);
  assert.equal(heard, 1);

  setArchitectureWindowStatus('h1', 'running');
  assert.equal(heard, 2);

  unsubscribe();
  setArchitectureWindowStatus('h1', 'succeeded');
  assert.equal(heard, 2);
});
