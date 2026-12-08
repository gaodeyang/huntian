/**
 * The executor: one window per machine, one turn inside it.
 *
 * A rollout runs headless — the fleet dials a machine, runs a command and
 * closes the connection. An architecture run is the opposite: the point is to
 * watch 浑天 configure the machine, so every machine gets a real window and a
 * real turn inside it. The operator watches the terminals, and the window's
 * caption says what the agent is doing there.
 *
 * The windows stay open. A window the operator is watching is not closed when
 * the turn ends — the work is done, but the terminal is where they read what
 * the agent did, and a terminal that vanishes the moment it is done is a
 * terminal they cannot read. What is bounded instead is the *work*: at most
 * five turns run at once, so twenty machines do not open twenty connections
 * and twenty conversations in the same tick.
 *
 * A machine that will not connect, or a turn that fails, is that machine's
 * problem and nobody else's: the run records it and moves on.
 */

import { mapWithConcurrency } from '../../infrastructure/ai/harness/fleet/semaphore';
import type { PlanStep } from '../../infrastructure/ai/harness/policy/planStore';
import type { ArchitectureRequirement } from '../../domain/models/architecture';
import type { Host } from '../../types';
import {
  bindArchitectureWindowSession,
  setArchitectureWindowStatus,
} from './architectureWindowsStore';
import {
  getArchitectureWindowOpener,
  type ArchitectureWindowResult,
} from './architectureWindowOpener';
import { runArchitectureTurn, type ArchitectureTurnDeps } from './architectureTurn';

/** How many machines are configured at the same time. */
export const ARCHITECTURE_MAX_CONCURRENT_TURNS = 5;

/** What one machine of the plan is asked to become. */
export interface ArchitectureExecutorTarget {
  stepId: string;
  hostId: string;
  hostLabel: string;
  hostname: string;
  unitName: string;
  role: string;
  requirements: ArchitectureRequirement[];
}

/** What the run came to. */
export interface ArchitectureExecutionSummary {
  /** The machines that met the expectation. */
  succeeded: number;
  /** The machines that did not. */
  failed: number;
  /** True when the operator stopped the run. */
  aborted: boolean;
}

/** The seams the app fills in; the tests replace them. */
export interface ArchitectureExecutorDeps {
  /** Injected in tests; the app opens the window through the registered opener. */
  openWindow?: (host: Host) => Promise<ArchitectureWindowResult>;
  /** Injected in tests; the app runs the turn. */
  runTurn?: typeof runArchitectureTurn;
  /** Injected in tests; the app reads the operator's settings. */
  turnDeps?: ArchitectureTurnDeps;
}

/**
 * The machine a step is about.
 *
 * The step is the source of truth: it froze the expectation at approval time,
 * so the executor reads the requirements from the step rather than from the
 * declaration the plan was built from. A step that names no machine, or that
 * froze nothing, is skipped — there is nothing to ask of it.
 */
export function architectureTargetOf(step: PlanStep): ArchitectureExecutorTarget | null {
  const hostId = step.hosts[0];
  if (!hostId) return null;
  const args = step.invocation?.args ?? {};
  const requirements = Array.isArray(args.requirements)
    ? (args.requirements as ArchitectureRequirement[])
    : [];
  return {
    stepId: step.id,
    hostId,
    hostLabel: step.hostLabels?.[hostId] ?? step.title,
    hostname: '',
    unitName: typeof args.unitName === 'string' ? args.unitName : step.agent?.unitName ?? '',
    role: typeof args.role === 'string' ? args.role : step.agent?.role ?? '',
    requirements,
  };
}

/** The machines a plan will configure, in the order the plan names them. */
export function architectureTargetsOf(
  steps: readonly PlanStep[],
  hosts: readonly Host[],
): ArchitectureExecutorTarget[] {
  const targets: ArchitectureExecutorTarget[] = [];
  for (const step of steps) {
    const target = architectureTargetOf(step);
    if (!target) continue;
    const host = hosts.find(entry => entry.id === target.hostId);
    if (!host) continue;
    targets.push({ ...target, hostname: host.hostname });
  }
  return targets;
}

/**
 * Configures every machine of the plan.
 *
 * The run's own signal stops it: a turn in flight is aborted, and a machine
 * that has not started yet is never started.
 */
export async function executeArchitectureRun(
  input: {
    planId: string;
    goal?: string;
    machines: readonly ArchitectureExecutorTarget[];
    /** The vault's machines: a window can only be opened for one of them. */
    hosts: readonly Host[];
    signal: AbortSignal;
  },
  deps: ArchitectureExecutorDeps = {},
): Promise<ArchitectureExecutionSummary> {
  const opener = deps.openWindow
    ?? ((host: Host) => {
      const registered = getArchitectureWindowOpener();
      if (!registered) {
        return Promise.resolve<ArchitectureWindowResult>({
          error: 'The app cannot open a window for a machine right now.',
        });
      }
      return registered.open(host);
    });
  const runTurn = deps.runTurn ?? runArchitectureTurn;

  let succeeded = 0;
  let failed = 0;

  await mapWithConcurrency(input.machines, ARCHITECTURE_MAX_CONCURRENT_TURNS, async target => {
    if (input.signal.aborted) {
      failed += 1;
      setArchitectureWindowStatus(target.hostId, 'failed', 'The run was stopped.');
      return;
    }
    const host = input.hosts.find(entry => entry.id === target.hostId);
    if (!host) {
      failed += 1;
      setArchitectureWindowStatus(target.hostId, 'failed', 'The machine is no longer in the vault.');
      return;
    }

    setArchitectureWindowStatus(target.hostId, 'preparing');
    const opened = await opener(host);
    if (!('sessionId' in opened)) {
      failed += 1;
      setArchitectureWindowStatus(target.hostId, 'failed', opened.error);
      return;
    }
    bindArchitectureWindowSession(target.hostId, opened.sessionId);

    setArchitectureWindowStatus(target.hostId, 'running');
    const result = await runTurn(
      {
        chatSessionId: `fleet-architecture-${input.planId}-${target.hostId}`,
        planId: input.planId,
        stepId: target.stepId,
        hostId: target.hostId,
        hostLabel: target.hostLabel,
        hostname: target.hostname,
        unitName: target.unitName,
        role: target.role,
        requirements: target.requirements,
        sessionId: opened.sessionId,
        ...(input.goal ? { goal: input.goal } : {}),
        signal: input.signal,
      },
      deps.turnDeps ?? {},
    );

    if (result.ok) {
      succeeded += 1;
      setArchitectureWindowStatus(target.hostId, 'succeeded', result.message);
      return;
    }
    failed += 1;
    setArchitectureWindowStatus(target.hostId, 'failed', result.error ?? result.message);
  });

  return { succeeded, failed, aborted: input.signal.aborted };
}
