/**
 * The wave scheduler — plan execution without the model (spec.md §3.1).
 *
 * While a plan is `executing` the model is out of the loop: this scheduler
 * replays each approved step's frozen invocation through the SAME capability
 * dispatch, permission evaluation and middleware chain as the loop's act
 * stage (via the shared ToolRunner), spending the one-shot plan grant issued
 * at approval time.
 *
 * Ordering: steps run in topological order, strictly sequentially — a step
 * never overlaps the next one because same-host SSH writes must stay ordered.
 * INSIDE a step the hosts fan out. A step without a rollout policy runs its
 * invocation once per host in a single batch. A step with one walks the
 * batches `planRolloutBatches` produced — canary first — runs each batch's
 * hosts concurrently under a cap, and passes the health gate before the next
 * batch is released.
 *
 * A terminal step needs a fresh exit code, with or without a rollout policy.
 * An exit of zero proves command completion, not service health.
 *
 * Failure semantics follow `rollout.onFailure`: `pause` halts the step,
 * cascades `skipped` to its dependents and leaves the plan `executing` for the
 * repair cycle; `rollback` halts the same way but moves the plan to
 * `rolling_back` and asks the model to PROPOSE the inverse operations;
 * `continue` records the failed hosts and keeps rolling out. No automatic
 * retry. Session acquisition failure is a host failure, never a plan abort.
 *
 * A step may carry a RESTORE PAIR — a backup command and a restore command
 * (spec.md §3.3). The backup runs on the machine before the change, and its
 * failure aborts that machine alone. When the change fails, the restore runs
 * on that machine and the machine is recorded `restored` — or `restore-failed`
 * when the restore itself failed, never a plain `failed`. A `rollback` policy
 * on a step with a restore pair puts the machines the step had changed back as
 * well, and the release ends `rolled_back`; without a restore pair the
 * rollback is still a proposal the model has to make.
 */

import type { ModelMessage } from 'ai';

import type { AIPermissionMode } from '../../types';
import { redactSecretsForModel } from '../modelSecretRedaction';
import type { AgentEvent } from '../types';
import { getPlanRecovery, inspectionPath, recoveryGuidance } from './planRecovery';
import type { ActingOutcome } from '../middleware/types';
import {
  globalOpsPlanStore,
  healthCheckInvocation,
  invocationHash,
  type InspectionTarget,
  type OpsPlan,
  type OpsPlanStore,
  type PlanStep,
  type PlanStepInvocation,
} from '../policy/planStore';
import { DEFAULT_FLEET_MAX_CONCURRENCY } from '../fleet/sessionPool';
import { mapWithConcurrency } from '../fleet/semaphore';
import type { StepSessionResolution } from './fleetScope';
import { planRolloutBatches, type RolloutBatch } from './rollout';
import type { ToolRunner } from '../turnDrivers/policyOps/toolExecutor';

export type { StepSessionResolution } from './fleetScope';

/** Step-boundary sink — the driver maps these onto audit records (spec.md §3.1). */
export interface WaveStepBoundaryEvent {
  type: 'step-start' | 'step-end';
  planId: string;
  stepId: string;
  title?: string;
  hosts?: string[];
  capabilityId?: string;
  /** step-end only: the terminal status the step landed on. */
  status?: 'done' | 'failed' | 'skipped';
  /** step-end only: failure/skip reason. */
  reason?: string;
  durationMs?: number;
}

/** One machine about to run inside a batch. */
export interface WaveHostStartEvent {
  type: 'host-start';
  planId: string;
  stepId: string;
  /** The machine, as the step names it. Absent for a step with no hosts. */
  host?: string;
  batch: number;
  canary: boolean;
}

/**
 * What one machine ended on.
 *
 * 'restored' and 'restore-failed' are the restore pair's own outcomes: the
 * change failed on that machine, and the operator's restore command either put
 * it back or could not. A machine that was put back is never recorded as a
 * plain 'failed' — 'failed' says the machine may be half-changed, and this one
 * is not.
 */
export type WaveHostOutcome = 'done' | 'failed' | 'restored' | 'restore-failed';

/** One machine's outcome inside a batch. */
export interface WaveHostEvent {
  type: 'host-end';
  planId: string;
  stepId: string;
  /** The machine, as the step names it. Absent for a step with no hosts. */
  host?: string;
  batch: number;
  canary: boolean;
  status: WaveHostOutcome;
  reason?: string;
  durationMs?: number;
}

/** The verdict of the gate between two batches. */
export interface WaveGateEvent {
  type: 'gate';
  planId: string;
  stepId: string;
  batch: number;
  kind: 'exit-code' | 'command' | 'ask';
  passed: boolean;
  reason?: string;
}

export type WaveStepEvent =
  | WaveStepBoundaryEvent
  | WaveHostStartEvent
  | WaveHostEvent
  | WaveGateEvent;

/** What an `ask` health gate puts in front of the user. */
export interface RolloutGateRequest {
  planId: string;
  stepId: string;
  title: string;
  batch: number;
  hosts: string[];
  /** One line per host of the batch that just finished. */
  outcomes: string[];
}

export interface WaveSchedulerDeps {
  runner: ToolRunner;
  /** Conversation context handed to tool executors (same as the loop's step messages). */
  stepMessages: ModelMessage[];
  emit: (event: AgentEvent) => void;
  chatSessionId: string;
  turnId: string;
  permissionMode: AIPermissionMode;
  signal: AbortSignal;
  planStore?: OpsPlanStore;
  /** A recheck must have a positive receipt, not merely a missing error. */
  requireExitCode?: boolean;
  /**
   * Acquires a terminal session for a host: reuse an open session, else start
   * one from vault credentials (driver-provided, spec.md §3.1).
   */
  resolveSession?: (host: string, step: PlanStep) => Promise<StepSessionResolution>;
  /** Optional sink for step boundaries, per-host starts and results, and gates. */
  onStepEvent?: (event: WaveStepEvent) => void;
  /** Hosts executed at the same time inside one batch (default: the fleet pool cap). */
  maxConcurrency?: number;
  /**
   * The user channel an `ask` health gate needs. Absent, such a gate fails
   * closed — a fleet is never released past a gate nobody answered.
   */
  requestGateApproval?: (request: RolloutGateRequest) => Promise<boolean>;
  /**
   * Closes the ephemeral sessions the rollout dialed. Runs on every exit path
   * — completed, paused, aborted — so a halted rollout cannot leave headless
   * SSH connections behind. The user's own sessions are never touched.
   */
  releaseSessions?: () => Promise<void>;
  /**
   * Holds at the next batch boundary while the rollout is paused from outside
   * (a fleet capability or the rollout card). Hosts already running are never
   * interrupted — a pause is a gate, not a kill.
   */
  waitWhilePaused?: (signal: AbortSignal) => Promise<void>;
}

export interface WaveHostFailure {
  stepId: string;
  /** Only set when the step fanned out to more than one host. */
  host?: string;
  reason: string;
}

export interface WaveSchedulerResult {
  /**
   * `paused` = a step failed and the plan stays `executing` for the repair
   * cycle. `rollback-required` = the plan is `rolling_back` and the model must
   * propose the inverse operations. `rolled-back` = the step's own restore
   * command put the machines back, and the plan is `rolled_back`.
   */
  status: 'completed' | 'paused' | 'aborted' | 'rollback-required' | 'rolled-back' | 'not-executable';
  /** Model-facing tool-result text. */
  summary: string;
  done: string[];
  failed: WaveHostFailure[];
  skipped: string[];
  /** Host tasks that failed under a `continue` policy — the rollout finished anyway. */
  degraded: WaveHostFailure[];
  /** Present on `rollback-required`: what the rollout already changed. */
  rollback?: { stepId: string; hosts: string[]; reason: string };
  /** Machines the restore pair put back after their change failed. */
  restored: WaveHostFailure[];
  /** Machines the restore pair could not put back — they need a human. */
  needsHuman: WaveHostFailure[];
}

/** The plan_update checklist view, enriched with step identity (spec.md §1.3). */
export function planItems(plan: OpsPlan): Array<{
  text: string;
  completed: boolean;
  id: string;
  status: PlanStep['status'];
  dependsOn?: string[];
}> {
  return plan.steps.map(step => ({
    text: `${step.id}: ${step.title}`,
    completed: step.status === 'done',
    id: step.id,
    status: step.status,
    ...(step.dependsOn.length ? { dependsOn: [...step.dependsOn] } : {}),
  }));
}

/**
 * Approved steps in dependency-first order. Cycle-safe (plan_propose validates
 * acyclicity; this guard keeps a corrupted plan from hanging the scheduler).
 */
export function topologicalOrder(steps: readonly PlanStep[]): PlanStep[] {
  const executable = new Map(
    steps.filter(step => step.status === 'approved').map(step => [step.id, step]),
  );
  const ordered: PlanStep[] = [];
  const visited = new Set<string>();
  const visit = (step: PlanStep, stack: Set<string>): void => {
    if (visited.has(step.id) || stack.has(step.id)) return;
    stack.add(step.id);
    for (const depId of step.dependsOn) {
      const dep = executable.get(depId);
      if (dep) visit(dep, stack);
    }
    stack.delete(step.id);
    visited.add(step.id);
    ordered.push(step);
  };
  for (const step of executable.values()) visit(step, new Set());
  return ordered;
}

function truncate(text: string, max = 200): string {
  return text.length > max ? `${text.slice(0, max)}…` : text;
}

/** The exit code a `terminal.execute` result carries, when it reports one. */
function toolResultExitCode(outcome: ActingOutcome): number | undefined {
  if (outcome.output.type !== 'json' && outcome.output.type !== 'error-json') return undefined;
  const value = outcome.output.value;
  if (!value || typeof value !== 'object') return undefined;
  if ('replayedCompletedResult' in value && value.replayedCompletedResult === true) return undefined;
  const code = (value as Record<string, unknown>).exitCode;
  // The terminal bridge uses -1 for a missing receipt, not a command exit.
  return typeof code === 'number' && Number.isInteger(code) && code >= 0 ? code : undefined;
}

function describeFailure(failure: WaveHostFailure): string {
  return failure.host === undefined ? failure.stepId : `${failure.stepId}[${failure.host}]`;
}

interface HostTaskResult {
  host?: string;
  /** Did the step's change take effect on this machine? */
  status: 'done' | 'failed';
  /** What the machine is recorded as. */
  outcome: WaveHostOutcome;
  unknown?: boolean;
  reason?: string;
}

interface ProbeResult {
  host?: string;
  passed: boolean;
  reason?: string;
}

type StepRunOutcome =
  | { status: 'done' }
  | { status: 'degraded'; failures: WaveHostFailure[] }
  | { status: 'failed'; reason: string; host?: string; recovery?: PlanStep['recovery'] }
  | { status: 'rollback'; reason: string; hosts: string[] }
  | { status: 'rolled-back'; reason: string; hosts: string[] }
  | { status: 'aborted' };

/**
 * Runs an approved plan. The ephemeral sessions a rollout dials are released on
 * every exit path — completed, paused, aborted, thrown — so a halted rollout
 * cannot leave headless SSH connections behind.
 */
export async function executePlan(
  planId: string,
  deps: WaveSchedulerDeps,
): Promise<WaveSchedulerResult> {
  try {
    return await runPlan(planId, deps);
  } finally {
    await releaseFleetSessions(deps);
  }
}

/** Closing a session must never mask the rollout's own outcome. */
async function releaseFleetSessions(deps: WaveSchedulerDeps): Promise<void> {
  if (!deps.releaseSessions) return;
  try {
    await deps.releaseSessions();
  } catch {
    // The pool reports its own dial/close failures per host.
  }
}

async function runPlan(
  planId: string,
  deps: WaveSchedulerDeps,
): Promise<WaveSchedulerResult> {
  const store = deps.planStore ?? globalOpsPlanStore;
  const initial = store.getById(planId);
  if (!initial || store.isEnding(initial.chatSessionId) || (initial.status !== 'approved' && initial.status !== 'executing')) {
    return {
      status: 'not-executable',
      summary: `Plan ${planId} is not executable (status: ${initial?.status ?? 'missing'}).`
        + ' It must be approved by the user before any step runs.',
      done: [],
      failed: [],
      skipped: [],
      degraded: [],
      restored: [],
      needsHuman: [],
    };
  }

  store.setPlanStatus(planId, 'executing');

  const done: string[] = [];
  const failed: WaveHostFailure[] = [];
  const degraded: WaveHostFailure[] = [];
  const skipped: string[] = [];
  /** Machines the restore pair put back after their change failed. */
  const restored: WaveHostFailure[] = [];
  /** Machines the restore pair could not put back — they need a human. */
  const needsHuman: WaveHostFailure[] = [];
  let rollback: WaveSchedulerResult['rollback'];
  let rollbackRequested = false;
  let rolledBack = false;
  let paused = false;
  let aborted = false;
  let updateSeq = 0;
  const concurrency = Math.max(1, deps.maxConcurrency ?? DEFAULT_FLEET_MAX_CONCURRENCY);

  const emitUpdate = (stepId: string, status: 'running' | 'completed' | 'failed') => {
    const current = store.getById(planId);
    if (!current) return;
    updateSeq += 1;
    deps.emit({
      id: `plan-update-${planId}-${updateSeq}`,
      type: 'plan_update',
      planId,
      itemId: `plan_${planId}_${stepId}`,
      status,
      items: planItems(current),
    } as AgentEvent);
  };

  /** Set when the step-start event fired; step-end durations derive from it. */
  let currentStepStartedAt: number | undefined;

  const endStep = (
    stepId: string,
    status: 'done' | 'failed' | 'skipped',
    reason?: string,
    withDuration = true,
  ) => {
    deps.onStepEvent?.({
      type: 'step-end',
      planId,
      stepId,
      status,
      ...(reason ? { reason } : {}),
      ...(withDuration && currentStepStartedAt !== undefined
        ? { durationMs: Date.now() - currentStepStartedAt }
        : {}),
    });
  };

  /** A halted step takes its transitive dependents with it (spec.md §3.1). */
  const cascadeSkips = (stepId: string) => {
    const current = store.getById(planId);
    if (!current) return;
    for (const dependent of store.dependentsOf(current, stepId)) {
      if (dependent.status === 'done' || dependent.status === 'failed') continue;
      const skipReason = `Dependency ${stepId} failed.`;
      store.setStepStatus(planId, dependent.id, 'skipped', skipReason);
      endStep(dependent.id, 'skipped', skipReason, false);
      skipped.push(dependent.id);
    }
  };

  const markFailed = (
    stepId: string,
    reason: string,
    host?: string,
    halt: 'pause' | 'rollback' | 'rolled-back' = 'pause',
    recovery?: PlanStep['recovery'],
  ) => {
    failed.push(host === undefined ? { stepId, reason } : { stepId, host, reason });
    const recorded = store.getById(planId)?.steps.find(item => item.id === stepId)?.recovery;
    const checkpoint = recovery?.kind === 'unknown' && recorded?.kind === 'unknown' ? recorded : recovery;
    store.setStepStatus(planId, stepId, 'failed', reason, checkpoint);
    endStep(stepId, 'failed', reason);
    cascadeSkips(stepId);
    emitUpdate(stepId, 'failed');
    if (halt === 'rollback') rollbackRequested = true;
    else if (halt === 'rolled-back') rolledBack = true;
    else paused = true;
  };

  /** One frozen invocation through the shared runner, with its host-bound grant. */
  const runInvocation = async (
    live: PlanStep,
    toolName: string,
    invocation: PlanStepInvocation,
    toolCallId: string,
  ): Promise<{ outcome: ActingOutcome } | { error: string }> => {
    // Session acquisition — reuse an open session for the host, else the
    // driver starts one; failure here is a host failure, never a plan abort.
    if (deps.signal.aborted) return { error: 'Stopped before session acquisition.' };
    const host = invocation.host;
    let sessionId: string | undefined;
    let identity: InspectionTarget | undefined;
    if (deps.resolveSession && host) {
      const resolution = await deps.resolveSession(host, live);
      if (resolution.error) {
        return { error: `Session acquisition failed for ${host}: ${resolution.error}` };
      }
      sessionId = resolution.sessionId;
      if (!sessionId) return { error: 'Session acquisition returned no session.' };
      if (resolution.hostId && resolution.hostname && inspectionPath(live) && invocation.capabilityId === live.invocation?.capabilityId) {
        identity = { host, hostId: resolution.hostId, hostname: resolution.hostname };
      }
    }

    const args: Record<string, unknown> = { ...invocation.args };
    if (sessionId !== undefined && args.sessionId !== undefined && args.sessionId !== sessionId) {
      return { error: 'The approved session no longer matches the resolved host. Check the target before retrying.' };
    }
    if (sessionId !== undefined) args.sessionId = sessionId;
    // The grant key must hash the FROZEN invocation (pre-injection), matching
    // what approval issued — runtime args enrichment never changes the key.
    const hash = await invocationHash(invocation);
    if (deps.signal.aborted) return { error: 'Stopped before dispatch.' };
    if (identity) {
      const current = store.getById(planId)?.steps.find(item => item.id === live.id);
      if (current?.status !== 'running') return { error: 'Plan changed before dispatch.' };
      const attempted = current.recovery?.kind === 'unknown' ? current.recovery.attempted ?? [] : [];
      store.setStepStatus(planId, live.id, 'running', undefined, { kind: 'unknown', attempted: [...attempted, identity] });
    }
    const outcome = await deps.runner.runToolCall({
      // Retries must not consume a previous attempt's mirrored approval.
      toolCallId: `${toolCallId}:${crypto.randomUUID()}`,
      toolName,
      args,
      plan: { planId, stepId: live.id, invocationHash: hash },
    }, deps.stepMessages, 0);
    return { outcome };
  };

  const denialReason = (outcome: ActingOutcome): string => (
    outcome.output.type === 'execution-denied'
      ? outcome.output.reason ?? 'Execution denied.'
      : truncate(redactSecretsForModel(outcome.preview))
  );

  /** True when the call was refused before it ran — the machine is as it was. */
  const wasDenied = (outcome: ActingOutcome): boolean =>
    outcome.output.type === 'execution-denied';

  /**
   * Runs a shell command on one machine, through the same frozen-call path as
   * the step's own change.
   *
   * The backup and the restore are the operator's own commands, and they run
   * like any other frozen call: one grant per machine, spent at the moment the
   * command runs.
   */
  const runShellOn = async (
    live: PlanStep,
    command: string,
    host: string | undefined,
    toolCallId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }> => {
    const shell = deps.runner.toolNameForCapability('terminal.execute');
    if (!shell) {
      return { ok: false, reason: 'No equipped tool provides capability terminal.execute.' };
    }
    const invocation: PlanStepInvocation = host === undefined
      ? { capabilityId: 'terminal.execute', args: { command } }
      : { capabilityId: 'terminal.execute', args: { command }, host };
    try {
      const ran = await runInvocation(live, shell, invocation, toolCallId);
      if ('error' in ran) return { ok: false, reason: ran.error };
      const { outcome } = ran;
      if (outcome.isError) return { ok: false, reason: denialReason(outcome) };
      const code = toolResultExitCode(outcome);
      if (code === undefined) return { ok: false, reason: 'Command outcome unknown: missing exit code.' };
      if (code !== 0) {
        return { ok: false, reason: `Command exited with code ${code}.` };
      }
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  };

  const runHostTask = async (
    live: PlanStep,
    toolName: string,
    batch: RolloutBatch,
    host: string | undefined,
    slot: number,
    fanOut: boolean,
  ): Promise<HostTaskResult> => {
    const startedAt = Date.now();
    // A step with no hosts has no per-machine story to tell.
    if (batch.hosts.length > 0) {
      deps.onStepEvent?.({
        type: 'host-start',
        planId,
        stepId: live.id,
        ...(host !== undefined ? { host } : {}),
        batch: batch.index,
        canary: batch.canary,
      });
    }
    const report = (outcome: WaveHostOutcome, reason?: string): HostTaskResult => {
      if (batch.hosts.length > 0) {
        deps.onStepEvent?.({
          type: 'host-end',
          planId,
          stepId: live.id,
          ...(host !== undefined ? { host } : {}),
          batch: batch.index,
          canary: batch.canary,
          status: outcome,
          ...(reason ? { reason } : {}),
          durationMs: Date.now() - startedAt,
        });
      }
      return {
        status: outcome === 'done' ? 'done' : 'failed',
        outcome,
        ...(host !== undefined ? { host } : {}),
        ...(reason ? { reason } : {}),
      };
    };

    const invocation: PlanStepInvocation = host === undefined
      ? live.invocation!
      : { ...live.invocation!, host };
    const toolCallId = fanOut
      ? `planstep-${planId}-${live.id}-b${batch.index}h${slot}`
      : `planstep-${planId}-${live.id}`;

    /**
     * The change failed on this machine.
     *
     * A paired restore undoes the change right here: the machine goes back to
     * what it was, and it says so. It is never recorded as a plain 'failed',
     * because 'failed' says the machine may be half-changed and this one is
     * not.
     */
    const putBack = async (reason: string): Promise<HostTaskResult> => {
      const undo = live.restore?.restoreCommand.trim();
      if (!undo) return report('failed', reason);
      const restoreId = fanOut
        ? `planstep-${planId}-${live.id}-b${batch.index}h${slot}-restore`
        : `planstep-${planId}-${live.id}-restore`;
      const result = await runShellOn(live, undo, host, restoreId);
      return result.ok === true
        ? report('restored', `${reason} The machine was put back.`)
        : report('restore-failed', `${reason} The restore failed: ${result.reason}`);
    };

    // The backup runs first: a machine that cannot be backed up must not be
    // changed at all, so a failed backup aborts this machine and no other.
    const backup = live.restore?.backupCommand.trim();
    if (backup) {
      const backupId = fanOut
        ? `planstep-${planId}-${live.id}-b${batch.index}h${slot}-backup`
        : `planstep-${planId}-${live.id}-backup`;
      const result = await runShellOn(live, backup, host, backupId);
      if (result.ok === false) return report('failed', `The backup failed: ${result.reason}`);
    }

    try {
      const ran = await runInvocation(live, toolName, invocation, toolCallId);
      // A machine that could not be reached never ran anything, so there is
      // nothing to put back.
      if ('error' in ran) return report('failed', ran.error);
      const { outcome } = ran;
      // An error without a command receipt does not prove the change failed.
      if (outcome.isError) {
        const reason = denialReason(outcome);
        if (wasDenied(outcome)) return report('failed', reason);
        if (toolResultExitCode(outcome) !== undefined) return putBack(reason);
        return { ...report('failed', reason), unknown: true };
      }
      const code = toolResultExitCode(outcome);
      if (invocation.capabilityId === 'terminal.execute' && code === undefined) {
        return { ...report('failed', 'No fresh command exit code received.'), unknown: true };
      }
      if (live.rollout || invocation.capabilityId === 'terminal.execute') {
        if (deps.requireExitCode && code === undefined) return report('failed', 'No exit code received.');
        if (typeof code === 'number' && code !== 0) {
          const value = outcome.output.type === 'json' ? outcome.output.value : undefined;
          const stderr = value && typeof value === 'object' && 'stderr' in value && typeof value.stderr === 'string'
            ? truncate(redactSecretsForModel(value.stderr.trim())) : '';
          return putBack(`Command exited with code ${code}.${stderr ? ' ' + stderr : ''}`);
        }
      }
      return report('done');
    } catch (error) {
      // One machine throwing must not take the batch down with it.
      return { ...report('failed', error instanceof Error ? error.message : String(error)), unknown: true };
    }
  };

  /**
   * Puts back the machines a halted step had changed.
   *
   * The restore command is the operator's own, so a rollback needs no model
   * and no new plan: the same frozen call, on the same machines, one grant
   * each. A restore that fails on one machine does not undo the others — those
   * machines are reported as needing a human.
   */
  const putBackChanged = async (
    live: PlanStep,
    hosts: ReadonlyArray<{ host: string; batch: number; canary: boolean }>,
    command: string,
  ): Promise<void> => {
    if (hosts.length === 0) return;
    await mapWithConcurrency([...hosts], concurrency, async (entry, slot) => {
      const startedAt = Date.now();
      const result = await runShellOn(
        live,
        command,
        entry.host,
        `planstep-${planId}-${live.id}-rollback-h${slot}`,
      );
      const reason = result.ok === true
        ? 'The machine was put back.'
        : `The restore failed: ${result.reason}`;
      deps.onStepEvent?.({
        type: 'host-end',
        planId,
        stepId: live.id,
        host: entry.host,
        batch: entry.batch,
        canary: entry.canary,
        status: result.ok ? 'restored' : 'restore-failed',
        reason,
        durationMs: Date.now() - startedAt,
      });
      const failure: WaveHostFailure = { stepId: live.id, host: entry.host, reason };
      if (result.ok) restored.push(failure);
      else needsHuman.push(failure);
    });
  };

  const runHealthGate = async (
    live: PlanStep,
    batch: RolloutBatch,
    results: readonly HostTaskResult[],
    fanOut: boolean,
  ): Promise<{ passed: boolean; reason?: string }> => {
    const check = live.rollout!.healthCheck!;

    if (check.kind === 'exit-code') {
      const bad = results.filter(result => result.status === 'failed');
      return bad.length === 0
        ? { passed: true }
        : {
          passed: false,
          reason: `Health gate (exit codes) failed on ${bad.map(entry => entry.host ?? live.id).join(', ')}.`,
        };
    }

    if (check.kind === 'ask') {
      if (!deps.requestGateApproval) {
        return {
          passed: false,
          reason: 'The health gate needs user confirmation but this turn has no approval channel.',
        };
      }
      const approved = await deps.requestGateApproval({
        planId,
        stepId: live.id,
        title: live.title,
        batch: batch.index,
        hosts: [...batch.hosts],
        outcomes: results.map(result => `${result.host ?? live.id}: ${
          result.status === 'done' ? 'ok' : result.reason ?? 'failed'}`),
      });
      return approved
        ? { passed: true }
        : { passed: false, reason: 'The user did not confirm the health gate.' };
    }

    const gate = healthCheckInvocation(live)!;
    const gateToolName = deps.runner.toolNameForCapability(gate.capabilityId);
    if (!gateToolName) {
      return {
        passed: false,
        reason: `No equipped tool provides capability ${gate.capabilityId} for the health gate.`,
      };
    }
    const hosts: Array<string | undefined> = batch.hosts.length > 0 ? [...batch.hosts] : [undefined];
    const probes = await mapWithConcurrency(hosts, concurrency, async (host, slot): Promise<ProbeResult> => {
      const invocation: PlanStepInvocation = host === undefined ? gate : { ...gate, host };
      const toolCallId = fanOut
        ? `planstep-${planId}-${live.id}-b${batch.index}h${slot}-gate`
        : `planstep-${planId}-${live.id}-gate`;
      try {
        const ran = await runInvocation(live, gateToolName, invocation, toolCallId);
        if ('error' in ran) {
          return { passed: false, reason: ran.error, ...(host !== undefined ? { host } : {}) };
        }
        const { outcome } = ran;
        if (outcome.isError) {
          return { passed: false, reason: denialReason(outcome), ...(host !== undefined ? { host } : {}) };
        }
        const code = toolResultExitCode(outcome);
        if (code === undefined) {
          return { passed: false, reason: 'No exit code received for the health probe.', ...(host ? { host } : {}) };
        }
        return code !== 0
          ? { passed: false, reason: `Health probe exited with code ${code}.`, ...(host !== undefined ? { host } : {}) }
          : { passed: true, ...(host !== undefined ? { host } : {}) };
      } catch (error) {
        return {
          passed: false,
          reason: error instanceof Error ? error.message : String(error),
          ...(host !== undefined ? { host } : {}),
        };
      }
    });

    const bad = probes.filter(probe => !probe.passed);
    return bad.length === 0
      ? { passed: true }
      : {
        passed: false,
        reason: `Health gate failed on ${bad.map(probe => probe.host ?? live.id).join(', ')}: ${bad[0].reason ?? 'probe failed'}`,
      };
  };

  /** Walks a step's batches: canary first, a gate between them, per-host results. */
  const runStep = async (live: PlanStep, toolName: string): Promise<StepRunOutcome> => {
    const batches = planRolloutBatches(live.hosts, live.rollout);
    const fanOut = batches.reduce((total, batch) => total + batch.hosts.length, 0) > 1;
    const onFailure = live.rollout?.onFailure ?? 'pause';
    const hostResults: HostTaskResult[] = [];
    /** Hosts a command actually ran on — the rollback plan's target list. */
    const touched: string[] = [];
    /** Hosts whose change succeeded — the machines a rollback has to put back. */
    const changed: Array<{ host: string; batch: number; canary: boolean }> = [];

    for (const batch of batches) {
      if (deps.signal.aborted) return { status: 'aborted' };
      if (deps.waitWhilePaused) await deps.waitWhilePaused(deps.signal);
      if (deps.signal.aborted) return { status: 'aborted' };
      const slots: Array<string | undefined> = batch.hosts.length > 0 ? [...batch.hosts] : [undefined];
      const results = await mapWithConcurrency(slots, concurrency, (host, slot) =>
        runHostTask(live, toolName, batch, host, slot, fanOut));
      hostResults.push(...results);
      for (const result of results) {
        if (result.host === undefined) continue;
        touched.push(result.host);
        if (result.status === 'done') {
          changed.push({ host: result.host, batch: batch.index, canary: batch.canary });
        }
        if (result.outcome === 'restored') {
          restored.push({
            stepId: live.id,
            host: result.host,
            reason: result.reason ?? 'The machine was put back.',
          });
        }
        if (result.outcome === 'restore-failed') {
          needsHuman.push({
            stepId: live.id,
            host: result.host,
            reason: result.reason ?? 'The restore failed.',
          });
        }
      }
      if (deps.signal.aborted) return { status: 'aborted' };

      const uncertain = results.find(result => result.unknown);
      if (uncertain) {
        return { status: 'failed', reason: uncertain.reason ?? 'Outcome unknown.', recovery: { kind: 'unknown' },
          ...(fanOut && uncertain.host ? { host: uncertain.host } : {}) };
      }
      const failures = results.filter(result => result.status === 'failed');
      if (failures.length > 0 && onFailure !== 'continue') {
        const reason = failures[0].reason ?? 'A host task failed.';
        if (onFailure === 'rollback') {
          // The step's own restore command puts the machines back: the same
          // frozen call, on the same machines, one grant each. A step without
          // a restore pair leaves the inverse to the model, as before.
          const undo = live.restore?.restoreCommand.trim();
          if (undo) {
            await putBackChanged(live, changed, undo);
            return { status: 'rolled-back', reason, hosts: touched };
          }
          return { status: 'rollback', reason, hosts: touched };
        }
        return {
          status: 'failed',
          reason,
          recovery: changed.length || results.some(item => item.outcome === 'restore-failed')
            ? { kind: 'unknown' } : { kind: 'retry' },
          // Only a fanned-out step has per-host failures to name; otherwise the
          // step itself is the unit that failed.
          ...(failures[0].host !== undefined && fanOut ? { host: failures[0].host } : {}),
        };
      }

      const isLastBatch = batch.index === batches.length - 1;
      // A batch that already failed is not probed: under `continue` the gate
      // would only repeat the failure the policy chose to tolerate.
      if (isLastBatch || failures.length > 0 || !live.rollout?.healthCheck) continue;

      const gate = await runHealthGate(live, batch, results, fanOut);
      deps.onStepEvent?.({
        type: 'gate',
        planId,
        stepId: live.id,
        batch: batch.index,
        kind: live.rollout.healthCheck.kind,
        passed: gate.passed,
        ...(gate.reason ? { reason: gate.reason } : {}),
      });
      if (gate.passed || onFailure === 'continue') continue;
      const reason = gate.reason ?? 'The health gate did not pass.';
      if (onFailure === 'rollback') {
        // The gate is the verdict on the batch that just ran, so the machines
        // that batch changed are put back too.
        const undo = live.restore?.restoreCommand.trim();
        if (undo) {
          await putBackChanged(live, changed, undo);
          return { status: 'rolled-back', reason, hosts: touched };
        }
        return { status: 'rollback', reason, hosts: touched };
      }
      return { status: 'failed', reason, recovery: live.rollout.healthCheck.kind === 'command'
        ? { kind: 'verify', batch: batch.index } : { kind: 'unknown' } };
    }

    const failures = hostResults.filter(result => result.status === 'failed');
    if (failures.length === 0) return { status: 'done' };
    return {
      status: 'degraded',
      failures: failures.map(failure => ({
        stepId: live.id,
        ...(failure.host !== undefined && fanOut ? { host: failure.host } : {}),
        reason: failure.reason ?? 'A host task failed.',
      })),
    };
  };

  const order = topologicalOrder(initial.steps);
  for (const step of order) {
    currentStepStartedAt = undefined;
    if (deps.signal.aborted) {
      aborted = true;
      break;
    }
    const current = store.getById(planId);
    const live = current?.steps.find(candidate => candidate.id === step.id);
    // Re-read from the store: a cascade may have skipped this step already.
    if (!live || live.status !== 'approved') continue;

    const unmet = live.dependsOn.find((depId) => {
      const dep = current?.steps.find(candidate => candidate.id === depId);
      return dep !== undefined && dep.status !== 'done';
    });
    if (unmet) {
      markFailed(live.id, `Dependency ${unmet} did not complete.`);
      break;
    }

    store.setStepStatus(planId, live.id, 'running');
    emitUpdate(live.id, 'running');
    deps.onStepEvent?.({
      type: 'step-start',
      planId,
      stepId: live.id,
      title: live.title,
      hosts: [...live.hosts],
      ...(live.invocation ? { capabilityId: live.invocation.capabilityId } : {}),
    });
    currentStepStartedAt = Date.now();

    if (!live.invocation) {
      markFailed(live.id, 'Step has no frozen invocation.');
      break;
    }
    const toolName = deps.runner.toolNameForCapability(live.invocation.capabilityId);
    if (!toolName) {
      markFailed(live.id, `No equipped tool provides capability ${live.invocation.capabilityId}.`);
      break;
    }

    const outcome = await runStep(live, toolName);

    if (outcome.status === 'aborted' || deps.signal.aborted) {
      markFailed(live.id, 'interrupted');
      aborted = true;
      break;
    }
    if (outcome.status === 'rollback') {
      rollback = { stepId: live.id, hosts: outcome.hosts, reason: outcome.reason };
      markFailed(live.id, outcome.reason, undefined, 'rollback');
      break;
    }
    if (outcome.status === 'rolled-back') {
      rollback = { stepId: live.id, hosts: outcome.hosts, reason: outcome.reason };
      markFailed(live.id, outcome.reason, undefined, 'rolled-back');
      break;
    }
    if (outcome.status === 'failed') {
      markFailed(live.id, outcome.reason, outcome.host, 'pause', outcome.recovery);
      break;
    }
    if (outcome.status === 'degraded') {
      degraded.push(...outcome.failures);
      const reason = `${outcome.failures.length} host task(s) failed; the rollout continued per policy.`;
      store.setStepStatus(planId, live.id, 'done', reason);
      endStep(live.id, 'done');
      done.push(live.id);
      emitUpdate(live.id, 'completed');
      continue;
    }
    store.setStepStatus(planId, live.id, 'done');
    endStep(live.id, 'done');
    done.push(live.id);
    emitUpdate(live.id, 'completed');
  }

  let status: WaveSchedulerResult['status'];
  if (aborted) {
    store.setPlanStatus(planId, 'aborted');
    status = 'aborted';
  } else if (rolledBack) {
    // The machines the step had changed were put back by the restore command.
    store.setPlanStatus(planId, 'rolled_back');
    status = 'rolled-back';
  } else if (rollbackRequested && rollback) {
    // The plan waits for the model to propose the inverse operations, which
    // the user approves like any other plan.
    store.setPlanStatus(planId, 'rolling_back');
    status = 'rollback-required';
  } else if (paused) {
    // The plan stays `executing` (paused); a repair edit demotes it back to
    // `awaiting_approval` through the store (spec.md §3 state machine).
    status = 'paused';
  } else {
    store.setPlanStatus(planId, 'completed');
    status = 'completed';
  }

  const lines: string[] = [];
  if (status === 'completed') {
    lines.push(`Plan ${planId} completed: ${done.length} step(s) executed successfully.`);
  } else if (status === 'aborted') {
    lines.push(`Plan ${planId} was aborted after ${done.length} step(s).`);
  } else if (status === 'rolled-back') {
    lines.push(`Plan ${planId} was rolled back at step ${rollback!.stepId}: ${rollback!.reason}`);
    lines.push(
      `The restore command put ${restored.length} machine(s) back`
      + `${needsHuman.length ? `; ${needsHuman.length} machine(s) could not be put back and need a human.` : '.'}`,
    );
  } else if (status === 'rollback-required') {
    lines.push(`Plan ${planId} halted for rollback at step ${rollback!.stepId}: ${rollback!.reason}`);
  } else {
    lines.push(`Plan ${planId} paused after a step failure. No step is retried automatically.`);
  }
  const checks = new Map(initial.steps.filter(step => step.verifyAfter).map(step => [step.id, step.verifyAfter]));
  for (const entry of done) {
    const verified = checks.get(entry);
    lines.push(verified ? '- verified by exit code: ' + verified + ' via ' + entry : '- done: ' + entry);
  }
  const finalSteps = store.getById(planId)?.steps ?? [];
  for (const check of finalSteps) {
    if (check.verifyAfter && check.status !== 'done') lines.push('- NOT VERIFIED: ' + check.verifyAfter + ' (' + check.status + ')');
  }
  for (const entry of failed) lines.push(`- FAILED ${describeFailure(entry)}: ${entry.reason}`);
  for (const entry of degraded) {
    lines.push(`- DEGRADED ${describeFailure(entry)}: ${entry.reason} (the rollout continued per policy)`);
  }
  for (const entry of restored) lines.push(`- RESTORED ${describeFailure(entry)}: ${entry.reason}`);
  for (const entry of needsHuman) {
    lines.push(`- NEEDS A HUMAN ${describeFailure(entry)}: ${entry.reason}`);
  }
  for (const entry of skipped) lines.push(`- skipped: ${entry} (depends on a failed step)`);

  if (status === 'rollback-required' && rollback) {
    lines.push(`The rollout already ran on: ${rollback.hosts.length > 0 ? rollback.hosts.join(', ') : 'no host'}.`);
    lines.push(
      'Rollback is a plan YOU propose: call plan_propose with the inverse operations for exactly those hosts.'
      + ' The user approves it like any other plan — nothing is undone automatically.',
    );
  } else if (status === 'rolled-back') {
    lines.push(
      'The restore command is the operator\'s own: it ran on the machines the step had changed.'
      + ' Nothing is left to propose.',
    );
  } else if (status === 'paused') {
    const pausedPlan = store.getById(planId) ?? initial;
    const recovery = getPlanRecovery(pausedPlan);
    lines.push('Plan version: ' + (pausedPlan.revisions?.at(-1)?.version ?? 1));
    lines.push(recovery ? recoveryGuidance(recovery) : 'Do not retry or propose a replacement while paused. Explain the failure and ask the user to choose: resume with plan_resume for fresh approval of unfinished steps, or end the paused plan in the chat banner before proposing a new plan. Ending does not roll back changes.');
  }
  return {
    status,
    summary: lines.join('\n'),
    done,
    failed,
    skipped,
    degraded,
    restored,
    needsHuman,
    ...(rollback ? { rollback } : {}),
  };
}
