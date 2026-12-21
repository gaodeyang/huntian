/**
 * The execution half of a plan, shared by every entry point.
 *
 * A plan reaches its machines through exactly one path: the wave scheduler
 * replays the frozen invocations through the shared ToolRunner, spending the
 * one-shot grants the approval issued. The chat (the model proposes a plan and
 * `plan_resume` raises the card) and the fleet panel (the operator composes a
 * plan and the panel raises its own card) are two doors into that one path —
 * so the rollout registration, the audit mirror and the session handling live
 * here, and both doors call them.
 *
 * Duplicating any of it would be the expensive mistake: a run recorded in one
 * place and audited in another is a run nobody can explain afterwards.
 */

import type { ModelMessage } from 'ai';

import type { AIPermissionMode } from '../../types';
import type { AgentEvent } from '../types';
import {
  getFleetRolloutRegistry,
  type FleetRolloutRegistry,
  type RolloutControl,
  type RolloutHostInit,
  type RolloutEndPhase,
} from '../fleet/rolloutRegistry';
import type { FleetHostStatus } from '../fleet/types';
import type { AuditSink } from '../policy/auditLog';
import type { OpsPlan, OpsPlanStore, PlanStep } from '../policy/planStore';
import type { ToolRunner } from '../turnDrivers/policyOps/toolExecutor';
import {
  executePlan,
  type RolloutGateRequest,
  type StepSessionResolution,
  type WaveHostOutcome,
  type WaveSchedulerResult,
  type WaveStepEvent,
} from './waveScheduler';

/**
 * One run record per host task: a plan that runs the same machine in two steps
 * keeps two records, so the card can tell the steps apart. A plan that names no
 * host has no fleet story — nothing is registered and the scheduler runs
 * exactly as it did before fleets existed.
 */
export interface FleetRolloutHandle {
  runId: string;
  control: RolloutControl;
}

export function beginFleetRollout(
  plan: OpsPlan,
  chatSessionId: string,
  registry: FleetRolloutRegistry,
): FleetRolloutHandle | undefined {
  const hosts: RolloutHostInit[] = [];
  let groupPath: string | undefined;
  for (const step of plan.steps) {
    if (step.status === 'done' || step.status === 'rejected') continue;
    if (groupPath === undefined && step.group) groupPath = step.group;
    for (const host of step.hosts) {
      hosts.push({
        hostId: host,
        ...(step.hostLabels?.[host] ? { label: step.hostLabels[host] } : {}),
        stepId: step.id,
      });
    }
  }
  if (hosts.length === 0) return undefined;
  const control = registry.begin({
    planId: plan.id,
    title: plan.goal,
    chatSessionId,
    ...(groupPath ? { groupPath } : {}),
    hosts,
  });
  return { runId: control.runId, control };
}

/**
 * How a machine's outcome lands in the run record.
 *
 * A machine that was put back is recorded as such: 'failed' would say it may
 * be half-changed, and it is not.
 */
export function hostStatusOf(outcome: WaveHostOutcome): FleetHostStatus {
  switch (outcome) {
    case 'done': return 'succeeded';
    case 'failed': return 'failed';
    case 'restored': return 'restored';
    case 'restore-failed': return 'restore-failed';
  }
}

/**
 * Mirrors the scheduler's per-host and gate events into the run record, which
 * is also where they reach the audit trail — the registry writes those records,
 * so a transition looks the same however it was caused.
 */
export function feedFleetRollout(
  registry: FleetRolloutRegistry,
  runId: string,
  event: WaveStepEvent,
): void {
  switch (event.type) {
    case 'host-start':
      if (event.host) {
        registry.recordHostStart(
          runId,
          { hostId: event.host, stepId: event.stepId },
          { batch: event.batch, canary: event.canary },
        );
      }
      break;
    case 'host-end':
      if (event.host) {
        registry.recordHostEnd(runId, { hostId: event.host, stepId: event.stepId }, {
          status: hostStatusOf(event.status),
          ...(event.reason ? { reason: event.reason } : {}),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        }, { batch: event.batch, canary: event.canary });
      }
      break;
    case 'gate':
      registry.recordGate(runId, {
        stepId: event.stepId,
        batch: event.batch,
        kind: event.kind,
        passed: event.passed,
        ...(event.reason ? { reason: event.reason } : {}),
      });
      break;
    // Step boundaries belong to the audit log, not to the run record.
    default:
      break;
  }
}

export function phaseFor(result: WaveSchedulerResult): RolloutEndPhase {
  switch (result.status) {
    case 'completed':
      // It finished, but some machines did not — the history must say so.
      return result.degraded.length > 0 ? 'failed' : 'completed';
    case 'aborted':
      return 'aborted';
    case 'rollback-required':
      return 'rolling_back';
    case 'rolled-back':
      // The restore command put the machines back; the release is closed out.
      return 'rolled_back';
    // 'paused' (a step failed and waits for a repair) and 'not-executable'.
    default:
      return 'failed';
  }
}

/**
 * Closes the rollout out. Runs on the throw path too: a run left controllable
 * after the scheduler is gone would offer pause / resume on a dead rollout.
 */
export function endFleetRollout(
  registry: FleetRolloutRegistry,
  rollout: FleetRolloutHandle | undefined,
  result?: WaveSchedulerResult,
): void {
  if (!rollout) return;
  registry.end(rollout.runId, result ? phaseFor(result) : 'failed');
}

export interface FleetPlanExecutionDeps {
  /** The shared ToolRunner — the same acting path the model's tool calls use. */
  runner: ToolRunner;
  store: OpsPlanStore;
  /** The session the plan belongs to; the audit trail and the run record key on it. */
  chatSessionId: string;
  turnId: string;
  permissionMode: AIPermissionMode;
  signal: AbortSignal;
  /** Conversation context handed to the tool executors. */
  stepMessages?: ModelMessage[];
  emit?: (event: AgentEvent) => void;
  /** Live-rollout registry the fleet capabilities and the card read. */
  registry?: FleetRolloutRegistry;
  /** Durable audit sink (spec.md §3.1). */
  audit?: AuditSink;
  /** The turn the plan belongs to, recorded on every audit line it writes. */
  auditTurnId?: string;
  /** Session acquisition for a step's host; failure is a step failure. */
  resolveSession?: (host: string, step: PlanStep) => Promise<StepSessionResolution>;
  /** The user channel an `ask` health gate needs. */
  requestGateApproval?: (request: RolloutGateRequest) => Promise<boolean>;
  /** Closes the ephemeral fleet sessions on every scheduler exit path. */
  releaseSessions?: () => Promise<void>;
  maxConcurrency?: number;
  requireExitCode?: boolean;
  onStepEvent?: (event: WaveStepEvent) => void;
}

export interface FleetPlanExecutionResult {
  /** Undefined when the plan named no host — there was no run to watch. */
  rollout?: FleetRolloutHandle;
  result: WaveSchedulerResult;
}

/**
 * Runs an approved plan and records what it did.
 *
 * The rollout is registered before the first wave and closed after the last,
 * so the fleet card and the audit trail see the same run whichever door the
 * plan came in through.
 */
export async function executeFleetPlan(
  plan: OpsPlan,
  deps: FleetPlanExecutionDeps,
): Promise<FleetPlanExecutionResult> {
  const registry = deps.registry ?? getFleetRolloutRegistry();
  const rollout = beginFleetRollout(plan, deps.chatSessionId, registry);
  const audit = deps.audit;

  const onStepEvent = (event: WaveStepEvent): void => {
    if (rollout) feedFleetRollout(registry, rollout.runId, event);
    deps.onStepEvent?.(event);
    if (!audit) return;
    const turn = deps.auditTurnId ? { turnId: deps.auditTurnId } : {};
    switch (event.type) {
      case 'step-start':
        audit.record(deps.chatSessionId, {
          ...turn,
          kind: 'step-start',
          planId: event.planId,
          stepId: event.stepId,
          ...(event.title ? { message: event.title } : {}),
          ...(event.capabilityId ? { capabilityId: event.capabilityId } : {}),
        });
        break;
      case 'step-end':
        audit.record(deps.chatSessionId, {
          ...turn,
          kind: 'step-end',
          planId: event.planId,
          stepId: event.stepId,
          ...(event.status ? { status: event.status } : {}),
          ...(event.reason ? { message: event.reason } : {}),
          ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
        });
        break;
      // Per-host and gate transitions are audited by the rollout registry,
      // which sees them however they were caused — see feedFleetRollout.
      default:
        break;
    }
  };

  // The turn's abort and an abort raised from outside the turn (a fleet
  // capability, the rollout card) are one signal as far as the scheduler is
  // concerned.
  const signal = rollout
    ? AbortSignal.any([deps.signal, rollout.control.signal])
    : deps.signal;

  let result: WaveSchedulerResult | undefined;
  try {
    result = await executePlan(plan.id, {
      runner: deps.runner,
      stepMessages: deps.stepMessages ?? [],
      emit: deps.emit ?? (() => {}),
      chatSessionId: deps.chatSessionId,
      turnId: deps.turnId,
      permissionMode: deps.permissionMode,
      signal,
      planStore: deps.store,
      requireExitCode: deps.requireExitCode,
      ...(deps.resolveSession ? { resolveSession: deps.resolveSession } : {}),
      ...(deps.maxConcurrency !== undefined ? { maxConcurrency: deps.maxConcurrency } : {}),
      ...(deps.requestGateApproval ? { requestGateApproval: deps.requestGateApproval } : {}),
      ...(deps.releaseSessions ? { releaseSessions: deps.releaseSessions } : {}),
      ...(rollout ? { waitWhilePaused: (s: AbortSignal) => rollout.control.waitWhilePaused(s) } : {}),
      onStepEvent,
    });
  } finally {
    endFleetRollout(registry, rollout, result);
  }

  return { ...(rollout ? { rollout } : {}), result: result! };
}
