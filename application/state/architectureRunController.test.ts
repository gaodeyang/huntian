/**
 * The architecture run: compose, raise the card, apply the answer.
 *
 * The run is the panel's own, so what matters here is that the card is raised
 * with the panel's source, that the answer freezes one step per machine, and
 * that an approved machine enters the registry the terminal pane reads.
 */

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetArchitectureRunForTests,
  answerArchitectureInteraction,
  getArchitectureRunState,
  startArchitectureRun,
  stopArchitectureRun,
} from './architectureRunController';
import type { ArchitectureExecutorTarget } from './architectureExecutor';
import {
  _resetArchitectureWindowsForTests,
  getArchitectureWindows,
} from './architectureWindowsStore';
import { resolveArchitecture } from '../../domain/architecturePlan';
import type { ArchitectureDeclaration } from '../../domain/models/architecture';
import type { Host } from '../../types';
import {
  clearAllInteractions,
  getPendingInteractionRequests,
} from '../../infrastructure/ai/shared/interaction/gate';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const HOSTS: Host[] = [
  { id: 'h1', label: 'web-01', hostname: '10.0.0.1', username: 'root', group: 'prod/web', tags: [], os: 'linux' },
  { id: 'h2', label: 'web-02', hostname: '10.0.0.2', username: 'root', group: 'prod/web', tags: [], os: 'linux' },
];

const DECLARATION: ArchitectureDeclaration = {
  id: 'arch-1',
  name: 'Web tier',
  version: 1,
  updatedAt: 0,
  units: [
    {
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [
        {
          assetKey: 'web-01',
          role: 'Frontend',
          requirements: [
            { kind: 'software', name: 'nginx', version: '1.25' },
            { kind: 'service', name: 'nginx', state: 'running' },
          ],
        },
        {
          assetKey: 'web-02',
          role: 'Frontend',
          requirements: [{ kind: 'port', port: 443, protocol: 'tcp' }],
        },
      ],
    },
  ],
};

beforeEach(() => {
  clearAllInteractions();
  _resetArchitectureRunForTests();
  _resetArchitectureWindowsForTests();
});

/** Waits for a condition the controller settles outside React's own ticks. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

/**
 * An executor that does nothing but remember what it was handed.
 *
 * The real executor opens windows and runs turns; what the controller owes it
 * is the list of approved machines, and that is what this one records.
 */
function fakeExecutor(): {
  execute: (input: { machines: readonly ArchitectureExecutorTarget[] }) => Promise<{
    succeeded: number;
    failed: number;
    aborted: boolean;
  }>;
  handed: ArchitectureExecutorTarget[][];
} {
  const handed: ArchitectureExecutorTarget[][] = [];
  return {
    handed,
    execute: async input => {
      handed.push([...input.machines]);
      return { succeeded: input.machines.length, failed: 0, aborted: false };
    },
  };
}

test('the run raises the panel\'s own card, and never the chat\'s', async () => {
  const resolution = resolveArchitecture(DECLARATION, HOSTS);
  void startArchitectureRun({ declaration: DECLARATION, resolution, goal: 'Bring the web tier up', hosts: HOSTS });

  await waitFor(() => getPendingInteractionRequests().length === 1);
  const card = getPendingInteractionRequests()[0];
  assert.equal(card.kind, 'plan-approval');
  // The chat renders the 'huntian' source only, so this card stays in the panel.
  assert.equal(card.source, 'fleet-panel');
  assert.equal(card.title, 'Bring the web tier up');

  // One step per machine: the operator approves a list of machines, not a shape.
  assert.equal(card.steps?.length, 2);
  assert.deepEqual(card.steps?.map(step => step.title), ['web-01', 'web-02']);
  assert.deepEqual(card.steps?.map(step => step.hosts), [['h1'], ['h2']]);
});

test('the approved machines enter the registry the terminal pane reads', async () => {
  const resolution = resolveArchitecture(DECLARATION, HOSTS);
  const executor = fakeExecutor();
  void startArchitectureRun(
    { declaration: DECLARATION, resolution, goal: 'Bring the web tier up', hosts: HOSTS },
    { execute: executor.execute },
  );

  await waitFor(() => getPendingInteractionRequests().length === 1);
  const card = getPendingInteractionRequests()[0];
  const steps = card.steps!;
  answerArchitectureInteraction(card.interactionId, {
    decisions: Object.fromEntries(steps.map(step => [step.id, 'approved' as const])),
  });

  await waitFor(() => getArchitectureRunState().phase === 'completed');
  assert.equal(getArchitectureRunState().phase, 'completed');

  const tasks = getArchitectureWindows();
  assert.deepEqual(tasks.map(task => task.hostId), ['h1', 'h2']);
  const task = tasks[0];
  assert.equal(task.planId, getArchitectureRunState().planId);
  assert.equal(task.stepId, 'arch-h1');
  assert.equal(task.hostLabel, 'web-01');
  assert.equal(task.unitName, 'Web');
  assert.equal(task.role, 'Frontend');
  // The requirements are the ones the operator wrote, in the operator's words.
  assert.deepEqual(task.requirements, ['nginx 1.25', 'nginx (running)']);
  // Nothing has happened to the machine yet: the window is still to come.
  assert.equal(task.status, 'approved');
});

test('a rejected machine never enters the registry', async () => {
  const resolution = resolveArchitecture(DECLARATION, HOSTS);
  const executor = fakeExecutor();
  void startArchitectureRun(
    { declaration: DECLARATION, resolution, goal: 'Bring the web tier up', hosts: HOSTS },
    { execute: executor.execute },
  );

  await waitFor(() => getPendingInteractionRequests().length === 1);
  const card = getPendingInteractionRequests()[0];
  const steps = card.steps!;
  answerArchitectureInteraction(card.interactionId, {
    decisions: {
      [steps[0].id]: 'approved',
      [steps[1].id]: 'rejected',
    },
  });

  await waitFor(() => getArchitectureRunState().phase === 'completed');
  assert.deepEqual(getArchitectureWindows().map(task => task.hostId), ['h1']);
  // The executor is handed the approved machine and nothing else.
  assert.deepEqual(executor.handed.map(machines => machines.map(machine => machine.hostId)), [['h1']]);
});

test('a run that is stopped mid-way says so', async () => {
  const resolution = resolveArchitecture(DECLARATION, HOSTS);
  void startArchitectureRun(
    { declaration: DECLARATION, resolution, goal: 'Bring the web tier up', hosts: HOSTS },
    {
      execute: async () => {
        stopArchitectureRun();
        return { succeeded: 0, failed: 2, aborted: true };
      },
    },
  );

  await waitFor(() => getPendingInteractionRequests().length === 1);
  const card = getPendingInteractionRequests()[0];
  answerArchitectureInteraction(card.interactionId, {
    decisions: Object.fromEntries((card.steps ?? []).map(step => [step.id, 'approved' as const])),
  });

  await waitFor(() => getArchitectureRunState().phase === 'aborted');
  assert.equal(getArchitectureRunState().phase, 'aborted');
});

test('a declaration that names no machine raises no card', async () => {
  const resolution = resolveArchitecture(DECLARATION, []);
  assert.equal(resolution.workItems.length, 0);

  await startArchitectureRun({ declaration: DECLARATION, resolution, goal: 'Bring the web tier up', hosts: HOSTS });

  assert.equal(getPendingInteractionRequests().length, 0);
  assert.equal(getArchitectureRunState().phase, 'idle');
  assert.equal(getArchitectureRunState().error, 'no-work');
  assert.deepEqual(getArchitectureWindows(), []);
});
