/**
 * The pipeline a release is made of.
 *
 * A release is not one command over a group: it is an ordered set of steps,
 * and each step changes the machines in its own way and carries its own
 * rollout shape. "Stop nginx, then upgrade it, then push the new config"
 * wants a different cadence per step — a config push can go out all at once,
 * a restart wants a canary and a gate between the batches — so the policy
 * belongs to the step, not to the release.
 *
 * This module is pure. It says what a step is and refuses the shapes that
 * cannot be executed; turning a pipeline into a plan happens one layer up,
 * where the plan's own types live.
 */

import type { RolloutFailurePolicy } from '../infrastructure/ai/harness/policy/planStore';

/** What a step does to the machines it runs on. */
export type FleetStepKind = 'command' | 'upload';

/** What decides whether a machine is healthy between batches. */
export type FleetGateKind = 'none' | 'exit-code' | 'command' | 'ask';

/** The capability a command step runs through. */
export const FLEET_COMMAND_CAPABILITY_ID = 'terminal.execute';

/** The capability a file step runs through. */
export const FLEET_UPLOAD_CAPABILITY_ID = 'sftp.upload';

/** The file a step sends to the machines. */
export interface FleetStepUpload {
  /** The file on this machine to send. */
  localPath: string;
  /** Where it lands on the machine. */
  remotePath: string;
  /** Octal mode, e.g. '644'. Empty means "leave it as it is". */
  mode: string;
}

/**
 * One step of the pipeline, as the operator edits it.
 *
 * The ids are the operator's handles on the steps: a dependency names the
 * step it waits for, and a hand placement or a canary names the machine. So
 * an id is stable for as long as the step is, and reordering the list does
 * not change it.
 */
export interface FleetStepDraft {
  id: string;
  title: string;
  kind: FleetStepKind;
  /** kind 'command': the shell command to run. */
  command: string;
  /** kind 'upload': the file to send. */
  upload: FleetStepUpload;
  strategy: 'all' | 'batch';
  batchSize: number;
  /** Released alone and gated first; every entry must be one of the targets. */
  canaryHostIds: string[];
  gateKind: FleetGateKind;
  /** gateKind 'command': the probe. */
  gateCommand: string;
  onFailure: RolloutFailurePolicy;
  /** The ids of the steps that must finish before this one starts. */
  dependsOn: string[];
}

/**
 * Why a pipeline cannot be run.
 *
 * Codes rather than sentences, so the panel renders them through i18n. The
 * step id is in every step-level error because a pipeline is read one card at
 * a time, and "a step is wrong" is not an answer.
 */
export type FleetPipelineError =
  | { code: 'no-steps' }
  | { code: 'duplicate-step'; stepId: string }
  | { code: 'title-required'; stepId: string }
  | { code: 'command-required'; stepId: string }
  | { code: 'upload-required'; stepId: string }
  | { code: 'dependency-self'; stepId: string }
  | { code: 'dependency-unknown'; stepId: string; dependencyId: string }
  | { code: 'dependency-cycle'; stepIds: string[] };

/** A step id that no other step shares. */
export function newFleetStepId(): string {
  return `step_${crypto.randomUUID()}`;
}

/** A blank command step — the shape a new card starts from. */
export function newFleetStepDraft(overrides: Partial<FleetStepDraft> = {}): FleetStepDraft {
  return {
    id: newFleetStepId(),
    title: '',
    kind: 'command',
    command: '',
    upload: { localPath: '', remotePath: '', mode: '' },
    strategy: 'batch',
    batchSize: 2,
    canaryHostIds: [],
    gateKind: 'none',
    gateCommand: '',
    onFailure: 'pause',
    dependsOn: [],
    ...overrides,
  };
}

/**
 * The capability a step runs through.
 *
 * A file step goes over the existing SFTP bridge rather than a second
 * transfer path, so it reuses the credential, jump-host and proxy chain the
 * machine is already reached by.
 */
export function fleetStepCapabilityId(step: FleetStepDraft): string {
  return step.kind === 'upload' ? FLEET_UPLOAD_CAPABILITY_ID : FLEET_COMMAND_CAPABILITY_ID;
}

/**
 * The steps in a new order.
 *
 * The list is the order for the steps that nothing else orders, so moving a
 * step moves it in the list and in nothing else: the waits that named it
 * still name it, and the plan the composer shows keeps the same shape.
 */
export function moveFleetStep(
  steps: readonly FleetStepDraft[],
  sourceId: string,
  targetId: string,
  position: 'before' | 'after',
): FleetStepDraft[] {
  const source = steps.find(step => step.id === sourceId);
  if (!source || sourceId === targetId) return [...steps];
  const rest = steps.filter(step => step.id !== sourceId);
  const targetIndex = rest.findIndex(step => step.id === targetId);
  if (targetIndex === -1) return [...steps];
  const at = position === 'before' ? targetIndex : targetIndex + 1;
  return [...rest.slice(0, at), source, ...rest.slice(at)];
}

/**
 * The steps without one, and without the waits that named it.
 *
 * A wait that names a step that is no longer there is a wait on nothing, and
 * the pipeline would refuse to run — so removing a step takes its waits with
 * it rather than leaving the release broken.
 */
export function removeFleetStep(
  steps: readonly FleetStepDraft[],
  stepId: string,
): FleetStepDraft[] {
  return steps
    .filter(step => step.id !== stepId)
    .map(step => (
      step.dependsOn.includes(stepId)
        ? { ...step, dependsOn: step.dependsOn.filter(id => id !== stepId) }
        : step
    ));
}

/**
 * The steps with their canaries cleared.
 *
 * A canary is one of the machines the step runs on, so a release that moves
 * its target leaves the old canary pointing at a machine the release no
 * longer touches — a promise the plan could not keep.
 */
export function withoutFleetCanaries(
  steps: readonly FleetStepDraft[],
): FleetStepDraft[] {
  return steps.map(step => (
    step.canaryHostIds.length ? { ...step, canaryHostIds: [] } : step
  ));
}

/**
 * The steps without one machine among their canaries.
 *
 * A machine taken out of the release cannot stay the canary of any step: the
 * canary is released before the rest, and a machine the release does not
 * touch is not released at all.
 */
export function withoutFleetCanary(
  steps: readonly FleetStepDraft[],
  hostId: string,
): FleetStepDraft[] {
  return steps.map(step => (
    step.canaryHostIds.includes(hostId)
      ? { ...step, canaryHostIds: step.canaryHostIds.filter(id => id !== hostId) }
      : step
  ));
}

/**
 * The frozen arguments of a step.
 *
 * The session is not among them: the scheduler resolves a session per host
 * and injects it, so the same frozen arguments work for every machine and the
 * approval covers exactly what was shown.
 */
export function fleetStepArgs(step: FleetStepDraft): Record<string, unknown> {
  if (step.kind === 'upload') {
    const mode = step.upload.mode.trim();
    return {
      localPath: step.upload.localPath.trim(),
      remotePath: step.upload.remotePath.trim(),
      ...(mode ? { mode } : {}),
    };
  }
  return { command: step.command.trim() };
}

/**
 * The shapes a pipeline cannot be run in.
 *
 * A dependency may name any other step, including one further down the list:
 * "run 3 before 1" is a thing an operator means, and the scheduler walks the
 * dependencies first, so the list stays the order for the steps that are not
 * ordered by anything else. What cannot be run is a dependency that names a
 * step that is not there, a step that waits for itself, and a cycle — the last
 * because a cycle is a set of steps that can never start.
 */
export function validateFleetPipeline(steps: readonly FleetStepDraft[]): FleetPipelineError[] {
  const errors: FleetPipelineError[] = [];
  if (!steps.length) {
    errors.push({ code: 'no-steps' });
    return errors;
  }

  const ids = new Set<string>();
  for (const step of steps) {
    if (ids.has(step.id)) {
      errors.push({ code: 'duplicate-step', stepId: step.id });
    } else {
      ids.add(step.id);
    }
  }

  for (const step of steps) {
    if (!step.title.trim()) {
      errors.push({ code: 'title-required', stepId: step.id });
    }
    if (step.kind === 'upload') {
      if (!step.upload.localPath.trim() || !step.upload.remotePath.trim()) {
        errors.push({ code: 'upload-required', stepId: step.id });
      }
    } else if (!step.command.trim()) {
      errors.push({ code: 'command-required', stepId: step.id });
    }

    for (const dependencyId of step.dependsOn) {
      if (dependencyId === step.id) {
        errors.push({ code: 'dependency-self', stepId: step.id });
      } else if (!ids.has(dependencyId)) {
        errors.push({ code: 'dependency-unknown', stepId: step.id, dependencyId });
      }
    }
  }

  const cycle = findCycle(steps);
  if (cycle) errors.push({ code: 'dependency-cycle', stepIds: cycle });

  return errors;
}

/**
 * The steps that wait for each other in a circle, if any do.
 *
 * A cycle is not a hang -- the scheduler refuses to start a step whose
 * dependency never finished -- but it is a pipeline that can never run, and
 * the operator should hear about it while they are still editing it.
 */
function findCycle(steps: readonly FleetStepDraft[]): string[] | null {
  const byId = new Map(steps.map(step => [step.id, step]));
  const state = new Map<string, 'visiting' | 'done'>();
  const stack: string[] = [];

  const visit = (id: string): string[] | null => {
    const current = state.get(id);
    if (current === 'done') return null;
    if (current === 'visiting') {
      const start = stack.indexOf(id);
      return stack.slice(start === -1 ? 0 : start);
    }
    state.set(id, 'visiting');
    stack.push(id);
    for (const dependencyId of byId.get(id)?.dependsOn ?? []) {
      // A step waiting for itself is reported as such; it is not a circle of
      // two or more, and saying both would be the same fact twice.
      if (dependencyId === id || !byId.has(dependencyId)) continue;
      const found = visit(dependencyId);
      if (found) return found;
    }
    stack.pop();
    state.set(id, 'done');
    return null;
  };

  for (const step of steps) {
    const found = visit(step.id);
    if (found) return found;
  }
  return null;
}
