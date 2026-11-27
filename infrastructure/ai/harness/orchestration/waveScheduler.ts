/**
 * The wave scheduler — plan execution without the model (spec.md §3.1).
 *
 * While a plan is `executing` the model is out of the loop: this scheduler
 * replays each approved step's frozen invocation through the SAME capability
 * dispatch, permission evaluation and middleware chain as the loop's act
 * stage (via the shared ToolRunner), spending the one-shot plan grant issued
 * at approval time.
 *
 * v1 ordering: steps run in topological order, strictly sequentially — a wave
 * never runs in parallel because same-host SSH writes must stay ordered.
 * Failure semantics: a failed step cascades `skipped` to its dependents, the
 * plan pauses (stays `executing`), and the failure summary goes back to the
 * model as the plan tool's result so it can propose a repair. No automatic
 * retry. Session acquisition failure is a step failure, never a plan abort.
 */

import type { ModelMessage } from 'ai';

import type { AIPermissionMode } from '../../types';
import type { AgentEvent } from '../types';
import {
  globalOpsPlanStore,
  invocationHash,
  type OpsPlan,
  type OpsPlanStore,
  type PlanStep,
} from '../policy/planStore';
import type { ToolRunner } from '../turnDrivers/policyOps/toolExecutor';

export interface StepSessionResolution {
  sessionId?: string;
  /** Present when no session could be acquired — becomes the step failure reason. */
  error?: string;
}

/** Step-boundary sink — the driver maps these onto audit records (spec.md §3.1). */
export interface WaveStepEvent {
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
  /**
   * Acquires a terminal session for the step's host: reuse an open session,
   * else start one from vault credentials (driver-provided, spec.md §3.1).
   */
  resolveSession?: (host: string, step: PlanStep) => Promise<StepSessionResolution>;
  /** Optional audit sink for step boundaries (start/end, duration, reason). */
  onStepEvent?: (event: WaveStepEvent) => void;
}

export interface WaveSchedulerResult {
  /** `paused` = a step failed and the plan stays `executing` for the repair cycle. */
  status: 'completed' | 'paused' | 'aborted' | 'not-executable';
  /** Model-facing tool-result text. */
  summary: string;
  done: string[];
  failed: Array<{ stepId: string; reason: string }>;
  skipped: string[];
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

export async function executePlan(
  planId: string,
  deps: WaveSchedulerDeps,
): Promise<WaveSchedulerResult> {
  const store = deps.planStore ?? globalOpsPlanStore;
  const initial = store.getById(planId);
  if (!initial || (initial.status !== 'approved' && initial.status !== 'executing')) {
    return {
      status: 'not-executable',
      summary: `Plan ${planId} is not executable (status: ${initial?.status ?? 'missing'}).`
        + ' It must be approved by the user before any step runs.',
      done: [],
      failed: [],
      skipped: [],
    };
  }

  store.setPlanStatus(planId, 'executing');

  const done: string[] = [];
  const failed: Array<{ stepId: string; reason: string }> = [];
  const skipped: string[] = [];
  let paused = false;
  let aborted = false;
  let updateSeq = 0;

  const emitUpdate = (stepId: string, status: 'running' | 'completed') => {
    const current = store.getById(planId);
    if (!current) return;
    updateSeq += 1;
    deps.emit({
      id: `plan-update-${planId}-${updateSeq}`,
      type: 'plan_update',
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

  /** Failure cascade (spec.md §3.1): dependents are skipped, the plan pauses. */
  const markFailed = (stepId: string, reason: string) => {
    failed.push({ stepId, reason });
    store.setStepStatus(planId, stepId, 'failed', reason);
    endStep(stepId, 'failed', reason);
    const current = store.getById(planId);
    if (current) {
      for (const dependent of store.dependentsOf(current, stepId)) {
        if (dependent.status === 'done' || dependent.status === 'failed') continue;
        const skipReason = `Dependency ${stepId} failed.`;
        store.setStepStatus(planId, dependent.id, 'skipped', skipReason);
        endStep(dependent.id, 'skipped', skipReason, false);
        skipped.push(dependent.id);
      }
    }
    emitUpdate(stepId, 'completed');
    paused = true;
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

    // Session acquisition — reuse an open session for the host, else the
    // driver starts one; failure here is a step failure, never a plan abort.
    let sessionId: string | undefined;
    const host = live.hosts[0];
    if (deps.resolveSession && host) {
      const resolution = await deps.resolveSession(host, live);
      if (resolution.error) {
        markFailed(live.id, `Session acquisition failed for ${host}: ${resolution.error}`);
        break;
      }
      sessionId = resolution.sessionId;
    }

    const args: Record<string, unknown> = { ...live.invocation.args };
    if (sessionId !== undefined && args.sessionId === undefined) args.sessionId = sessionId;
    // The grant key must hash the FROZEN invocation (pre-injection), matching
    // what approval issued — runtime args enrichment never changes the key.
    const hash = await invocationHash(live.invocation);
    const outcome = await deps.runner.runToolCall({
      toolCallId: `planstep-${planId}-${live.id}`,
      toolName,
      args,
      plan: { planId, stepId: live.id, invocationHash: hash },
    }, deps.stepMessages, 0);

    if (deps.signal.aborted) {
      markFailed(live.id, 'interrupted');
      aborted = true;
      break;
    }
    if (outcome.isError) {
      const reason = outcome.output.type === 'execution-denied'
        ? outcome.output.reason ?? 'Execution denied.'
        : truncate(outcome.preview);
      markFailed(live.id, reason);
      break;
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
  } else {
    lines.push(`Plan ${planId} paused after a step failure. No step is retried automatically.`);
  }
  for (const entry of done) lines.push(`- done: ${entry}`);
  for (const entry of failed) lines.push(`- FAILED ${entry.stepId}: ${entry.reason}`);
  for (const entry of skipped) lines.push(`- skipped: ${entry} (depends on a failed step)`);
  if (status === 'paused') {
    lines.push('To recover, propose a repair: an edited step re-enters approval before it runs.');
  }
  return { status, summary: lines.join('\n'), done, failed, skipped };
}
