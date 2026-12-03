/**
 * `plan_propose` / `plan_resume` — the plan-first gate's model-facing tools
 * (docs/huntian/spec.md §3, interactions.md §5.3).
 *
 * Harness-local meta tools like ask_user: never a catalog capability, so
 * codegen and other agent surfaces do not see it. One call covers the whole
 * gate cycle — validate → store the plan as `awaiting_approval` → raise the
 * approval card (re-raised while edited steps cycle back through approval) →
 * on approval hand the frozen invocations to the wave scheduler, which runs
 * them through the shared ToolRunner and spends the one-shot plan grants.
 * The scheduler's summary becomes the tool result, so a failure returns to
 * the model as an ordinary observation and it can propose a repair.
 *
 * `plan_resume` is the restart affordance (spec.md §3.1 "Reconcile"): after a
 * boot reconcile marked interrupted steps `failed (interrupted)`, resume
 * re-arms the unfinished steps through a FRESH approval cycle — nothing ever
 * re-runs on the strength of a pre-restart approval, because the one-shot
 * grants died with the old process.
 */

import { jsonSchema, tool } from 'ai';
import type { ModelMessage } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import type { AIPermissionMode } from '../../../../types';
import { generateId } from '../../../../aiChatStreamingSupport';
import { requestInteraction as defaultRequestInteraction } from '../../../../shared/interaction/gate';
import type { InteractionScope } from '../../../../shared/interaction/types';
import type { AgentEvent } from '../../../types';
import type { AgentToolsBundle } from '../../../capabilityTools';
import {
  globalOpsPlanStore,
  type OpsPlan,
  type OpsPlanStore,
  type PlanStep,
  type RolloutPolicy,
} from '../../../policy/planStore';
import { requestPlanApproval, type PlanApprovalEvent } from '../../../policy/planApproval';
import type { InMemoryPlanGrantStore } from '../../../policy/permissionEngine';
import type { AuditInput, AuditSink } from '../../../policy/auditLog';
import { resolveFleetTargets } from '../../../fleet/targetRegistry';
import type { FleetHostStatus } from '../../../fleet/types';
import {
  getFleetRolloutRegistry,
  type FleetRolloutRegistry,
  type RolloutControl,
  type RolloutHostInit,
  type RolloutEndPhase,
} from '../../../fleet/rolloutRegistry';
import {
  MAX_ROLLOUT_BATCH_SIZE,
  validateRolloutShape,
  validateRolloutTargets,
} from '../../../orchestration/rollout';
import {
  executePlan,
  planItems,
  type RolloutGateRequest,
  type StepSessionResolution,
  type WaveHostOutcome,
  type WaveSchedulerResult,
  type WaveStepEvent,
} from '../../../orchestration/waveScheduler';
import type { ToolRunner } from '../toolExecutor';

export const PLAN_PROPOSE_TOOL_NAME = 'plan_propose';

export interface PlanProposeStepInput {
  id: string;
  title: string;
  detail?: string;
  hosts?: string[];
  /**
   * Vault group path (e.g. 'prod/web'). Resolved into host ids when the plan
   * is proposed, and the resolved list is what the user approves — the group
   * is never re-expanded at execution time.
   */
  group?: string;
  dependsOn?: string[];
  invocation?: { capabilityId: string; args?: Record<string, unknown> };
  /** Fleet rollout semantics; omit to run the step once per host in one go. */
  rollout?: RolloutPolicy;
}

export interface PlanProposeInput {
  goal: string;
  steps: PlanProposeStepInput[];
}

const PLAN_PROPOSE_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    goal: {
      type: 'string',
      description: 'One-sentence objective the plan achieves, in the conversation language.',
    },
    steps: {
      type: 'array',
      minItems: 1,
      description: 'The plan steps in execution order. Each step freezes the exact invocation that runs after approval.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Short unique step id, e.g. s1.' },
          title: { type: 'string', description: 'What this step does, in the conversation language.' },
          detail: { type: 'string', description: 'Optional longer explanation, expected output, or rollback note.' },
          hosts: {
            type: 'array',
            items: { type: 'string' },
            description: 'Target host ids, hostnames, or open session ids. The step runs its invocation once per host; a step with no hosts runs once, unbound.',
          },
          group: {
            type: 'string',
            description: 'Vault group path (e.g. "prod/web") whose hosts the step targets. Resolved into an explicit host list when the plan is proposed, and that resolved list is what the user approves — the group is never re-expanded later. Merged with `hosts`.',
          },
          dependsOn: {
            type: 'array',
            items: { type: 'string' },
            description: 'Ids of steps that must complete before this one runs.',
          },
          invocation: {
            type: 'object',
            description: 'The frozen tool invocation executed once the step is approved.',
            properties: {
              capabilityId: { type: 'string', description: 'Capability id of the tool to run, e.g. terminal.execute.' },
              args: { type: 'object', description: 'Exact tool arguments. Do not include sessionId — the scheduler injects it from the resolved session.' },
            },
            required: ['capabilityId', 'args'],
          },
          rollout: {
            type: 'object',
            description: 'How the step is rolled out across its hosts. Omit to run every host at once with no gate.',
            properties: {
              strategy: {
                type: 'string',
                enum: ['all', 'batch'],
                description: '"all" runs every host in one batch; "batch" walks batches of at most batchSize hosts.',
              },
              batchSize: {
                type: 'integer',
                minimum: 1,
                maximum: MAX_ROLLOUT_BATCH_SIZE,
                description: `Hosts per batch. Required when strategy is "batch" (max ${MAX_ROLLOUT_BATCH_SIZE}).`,
              },
              canaryHosts: {
                type: 'array',
                items: { type: 'string' },
                description: 'Hosts that run alone in a leading batch and must pass the gate before the rest are released. Every entry must also appear in the step\'s hosts.',
              },
              healthCheck: {
                type: 'object',
                description: 'The gate between batches. "exit-code" grades the batch on its own exit codes; "command" runs a probe on each host of the batch (exit code 0 = healthy); "ask" asks the user.',
                properties: {
                  kind: { type: 'string', enum: ['exit-code', 'command', 'ask'] },
                  command: { type: 'string', description: 'Probe command. Required when kind is "command".' },
                  timeoutMs: { type: 'integer', minimum: 1, description: 'Probe timeout in ms.' },
                },
                required: ['kind'],
              },
              onFailure: {
                type: 'string',
                enum: ['pause', 'rollback', 'continue'],
                description: '"pause" halts the step and waits for a repair; "rollback" halts and asks you to propose the inverse operations for the hosts already changed; "continue" records the failed hosts and keeps rolling out.',
              },
            },
            required: ['strategy', 'onFailure'],
          },
        },
        required: ['id', 'title', 'invocation'],
      },
    },
  },
  required: ['goal', 'steps'],
  additionalProperties: false,
};

const PLAN_PROPOSE_DESCRIPTION =
  'Propose a multi-step operations plan for explicit user approval. Every step freezes the exact invocation (capabilityId + args) that will run; the user approves, edits, or rejects each step individually, and only approved steps execute — through the plan scheduler, in dependency order, without further approval prompts. A step may target a whole fleet: name its hosts (or a vault group) and add a rollout policy to release them in batches, canary first, behind a health gate. While a plan is active, direct write-tool calls are blocked: put all write work into plan steps. Read-only tools stay available. If a step fails the plan pauses and the failure is reported here; propose a repair by editing the failed step, which re-enters approval. A rollout that asked for a rollback halts and reports the hosts it already changed — you then propose the inverse operations as a new plan; nothing is ever undone automatically.';

function hasDependencyCycle(steps: PlanProposeStepInput[]): boolean {
  const byId = new Map(steps.map(step => [step.id, step]));
  const state = new Map<string, 'visiting' | 'done'>();
  const visit = (id: string): boolean => {
    const mark = state.get(id);
    if (mark === 'done') return false;
    if (mark === 'visiting') return true;
    state.set(id, 'visiting');
    for (const dep of byId.get(id)?.dependsOn ?? []) {
      if (byId.has(dep) && visit(dep)) return true;
    }
    state.set(id, 'done');
    return false;
  };
  return steps.some(step => visit(step.id));
}

/** Structural validation; capability ids are checked against the runner separately. */
export function validatePlanInput(input: PlanProposeInput): string[] {
  const errors: string[] = [];
  if (typeof input.goal !== 'string' || !input.goal.trim()) {
    errors.push('goal is required.');
  }
  if (!Array.isArray(input.steps) || input.steps.length === 0) {
    errors.push('At least one step is required.');
    return errors;
  }
  const ids = new Set<string>();
  for (const step of input.steps) {
    if (typeof step.id !== 'string' || !step.id.trim()) {
      errors.push('Every step needs a non-empty id.');
      continue;
    }
    if (ids.has(step.id)) errors.push(`Duplicate step id "${step.id}".`);
    ids.add(step.id);
    if (typeof step.title !== 'string' || !step.title.trim()) {
      errors.push(`Step ${step.id}: title is required.`);
    }
    const invocation = step.invocation as PlanProposeStepInput['invocation'];
    if (!invocation || typeof invocation.capabilityId !== 'string' || !invocation.capabilityId.trim()) {
      errors.push(`Step ${step.id}: invocation.capabilityId is required — a plan step must freeze the exact call it will run.`);
    }
    if (invocation && invocation.args !== undefined && (
      typeof invocation.args !== 'object' || invocation.args === null || Array.isArray(invocation.args)
    )) {
      errors.push(`Step ${step.id}: invocation.args must be an object.`);
    }
    if (step.group !== undefined && (typeof step.group !== 'string' || !step.group.trim())) {
      errors.push(`Step ${step.id}: group must be a non-empty group path, e.g. "prod/web".`);
    }
    if (step.hosts !== undefined && !Array.isArray(step.hosts)) {
      errors.push(`Step ${step.id}: hosts must be an array of strings.`);
    }
    // The canary/host subset check needs the resolved machine list, so it runs
    // in execute() once the group has been expanded.
    if (step.rollout) errors.push(...validateRolloutShape(step.id, step.rollout));
  }
  for (const step of input.steps) {
    for (const dep of step.dependsOn ?? []) {
      if (dep === step.id) errors.push(`Step ${step.id} depends on itself.`);
      else if (!ids.has(dep)) errors.push(`Step ${step.id} depends on unknown step "${dep}".`);
    }
  }
  if (errors.length === 0 && hasDependencyCycle(input.steps)) {
    errors.push('dependsOn contains a cycle.');
  }
  return errors;
}

/** Everything the driver provides for proposal → approval → scheduled execution. */
export interface PlanExecutionDeps {
  /** The shared ToolRunner; resolved lazily because the runner needs the bundle this tool ships in. */
  getRunner: () => ToolRunner | undefined;
  emit: (event: AgentEvent) => void;
  permissionMode: AIPermissionMode;
  /** Session acquisition for a step's host (spec.md §3.1); failure is a step failure. */
  resolveSession?: (host: string, step: PlanStep) => Promise<StepSessionResolution>;
  /** Hosts executed at the same time inside one batch (default: the fleet pool cap). */
  maxConcurrency?: number;
  /** The user channel an `ask` health gate needs; absent, such a gate fails closed. */
  requestGateApproval?: (request: RolloutGateRequest) => Promise<boolean>;
  /** Closes the ephemeral fleet sessions on every scheduler exit path. */
  releaseSessions?: () => Promise<void>;
  /** Live-rollout registry the fleet capabilities and the card read (default: the app-wide one). */
  rollouts?: FleetRolloutRegistry;
  /** Injects a user-role message at the next step boundary (plan rejection notice). */
  pushUserNotice?: (text: string) => void;
  /** Durable audit sink (spec.md §3.1); the driver passes the global log. */
  audit?: AuditSink;
}

export interface CreatePlanToolDeps extends PlanExecutionDeps {
  chatSessionId: string;
  turnId?: string;
  scope?: InteractionScope;
  planStore?: OpsPlanStore;
  grants?: InMemoryPlanGrantStore;
  /** Injectable for tests (same pattern as askUserTool). */
  requestInteraction?: typeof defaultRequestInteraction;
  /** Approval rounds before giving up with the plan still awaiting approval. */
  maxApprovalRounds?: number;
}

function createAuditRecorder(deps: CreatePlanToolDeps): (input: AuditInput) => void {
  const audit = deps.audit;
  return (input: AuditInput) => {
    audit?.record(deps.chatSessionId, {
      ...(deps.turnId ? { turnId: deps.turnId } : {}),
      ...input,
    });
  };
}

/** Host tasks the plan will run — the fan-out total, not the step count. */
function targetCount(plan: OpsPlan): number {
  return plan.steps.reduce((total, step) => total + Math.max(1, step.hosts.length), 0);
}

// --- live rollout registration ----------------------------------------------
//
// The scheduler runs inside this tool call, so nothing else in the turn can
// reach it. Registering the rollout in the app-wide registry is what lets the
// fleet capabilities and the rollout card watch it and pause / resume / abort
// it from the outside — including from another chat session.

interface LiveRollout {
  runId: string;
  control: RolloutControl;
}

/**
 * One run record per host task: a plan that runs the same machine in two steps
 * keeps two records, so the card can tell the steps apart. A plan that names no
 * host has no fleet story — nothing is registered and the scheduler runs
 * exactly as it did before fleets existed.
 */
function beginRollout(
  plan: OpsPlan,
  chatSessionId: string,
  registry: FleetRolloutRegistry,
): LiveRollout | undefined {
  const hosts: RolloutHostInit[] = [];
  let groupPath: string | undefined;
  for (const step of plan.steps) {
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
function hostStatusOf(outcome: WaveHostOutcome): FleetHostStatus {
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
function feedRollout(registry: FleetRolloutRegistry, runId: string, event: WaveStepEvent): void {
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

function phaseFor(result: WaveSchedulerResult): RolloutEndPhase {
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
function endRollout(
  registry: FleetRolloutRegistry,
  rollout: LiveRollout | undefined,
  result?: WaveSchedulerResult,
): void {
  if (!rollout) return;
  registry.end(rollout.runId, result ? phaseFor(result) : 'failed');
}

function emitPlanSnapshot(
  deps: CreatePlanToolDeps,
  plan: OpsPlan,
  status: 'running' | 'completed',
): void {
  deps.emit({
    id: `plan-update-${plan.id}-${generateId()}`,
    type: 'plan_update',
    itemId: `plan_${plan.id}`,
    status,
    items: planItems(plan),
  } as AgentEvent);
}

interface GateToolOptions {
  messages?: ModelMessage[];
  abortSignal?: AbortSignal;
}

/**
 * The shared gate cycle behind plan_propose and plan_resume: raise the
 * approval card (bounded re-raise rounds while edited steps cycle back),
 * then — only on approval — hand the frozen invocations to the wave
 * scheduler. The scheduler's summary becomes the tool result.
 */
async function approveAndExecute(
  planId: string,
  deps: CreatePlanToolDeps,
  store: OpsPlanStore,
  toolOptions: GateToolOptions,
): Promise<string> {
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  const maxApprovalRounds = deps.maxApprovalRounds ?? 3;
  const audit = deps.audit;
  const auditRecord = createAuditRecorder(deps);

  // Approval cycle: an answered round that leaves the plan
  // `awaiting_approval` (edited steps went back to pending) re-raises the
  // card — bounded so an edit loop cannot pin the turn forever.
  const approvalDeps = {
    planStore: store,
    ...(deps.grants ? { grants: deps.grants } : {}),
    requestInteraction,
    ...(audit
      ? {
        onEvent: (event: PlanApprovalEvent) => {
          if (event.type === 'approval') {
            auditRecord({
              kind: 'approval',
              planId: event.planId,
              ...(event.stepId ? { stepId: event.stepId } : {}),
              ...(event.decision ? { status: event.decision } : {}),
              message: `Plan approval decision: ${event.decision ?? 'none'}`,
            });
          } else {
            auditRecord({
              kind: 'plan',
              planId: event.planId,
              ...(event.status ? { status: event.status } : {}),
              ...(event.summary ? { message: event.summary } : {}),
            });
          }
        },
      }
      : {}),
  };
  const approvalOptions = {
    ...(deps.turnId ? { turnId: deps.turnId } : {}),
    ...(deps.scope ? { scope: deps.scope } : {}),
  };
  let outcome = await requestPlanApproval(planId, approvalDeps, approvalOptions);
  for (let round = 1; round < maxApprovalRounds; round += 1) {
    if (outcome.status !== 'answered') break;
    const current = store.getById(planId);
    if (!current || current.status !== 'awaiting_approval') break;
    outcome = await requestPlanApproval(planId, approvalDeps, approvalOptions);
  }

  const final = store.getById(planId);
  if (!final) return outcome.summary;

  if (final.status === 'approved') {
    // The runner check passed at validation; re-read because turns differ.
    const executor = deps.getRunner();
    if (!executor) {
      return `${outcome.summary}\n\nPlan approved but no tool runner is available in this turn; execution did not start.`;
    }
    const registry = deps.rollouts ?? getFleetRolloutRegistry();
    const rollout = beginRollout(final, deps.chatSessionId, registry);
    const turnSignal = toolOptions.abortSignal ?? new AbortController().signal;
    const onStepEvent = (event: WaveStepEvent): void => {
      if (rollout) feedRollout(registry, rollout.runId, event);
      if (!audit) return;
      switch (event.type) {
        case 'step-start':
          auditRecord({
            kind: 'step-start',
            planId: event.planId,
            stepId: event.stepId,
            ...(event.title ? { message: event.title } : {}),
            ...(event.capabilityId ? { capabilityId: event.capabilityId } : {}),
          });
          break;
        case 'step-end':
          auditRecord({
            kind: 'step-end',
            planId: event.planId,
            stepId: event.stepId,
            ...(event.status ? { status: event.status } : {}),
            ...(event.reason ? { message: event.reason } : {}),
            ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
          });
          break;
        // Per-host and gate transitions are audited by the rollout registry,
        // which sees them however they were caused — see feedRollout.
        default:
          break;
      }
    };
    let result: WaveSchedulerResult | undefined;
    try {
      result = await executePlan(final.id, {
        runner: executor,
        stepMessages: toolOptions.messages ?? [],
        emit: deps.emit,
        chatSessionId: deps.chatSessionId,
        turnId: deps.turnId ?? '',
        permissionMode: deps.permissionMode,
        // The turn's abort and an abort raised from outside the turn (a fleet
        // capability, the rollout card) are one signal as far as the scheduler
        // is concerned.
        signal: rollout ? AbortSignal.any([turnSignal, rollout.control.signal]) : turnSignal,
        planStore: store,
        ...(deps.resolveSession ? { resolveSession: deps.resolveSession } : {}),
        ...(deps.maxConcurrency !== undefined ? { maxConcurrency: deps.maxConcurrency } : {}),
        ...(deps.requestGateApproval ? { requestGateApproval: deps.requestGateApproval } : {}),
        ...(deps.releaseSessions ? { releaseSessions: deps.releaseSessions } : {}),
        ...(rollout
          ? { waitWhilePaused: (signal: AbortSignal) => rollout.control.waitWhilePaused(signal) }
          : {}),
        ...(rollout || audit ? { onStepEvent } : {}),
      });
    } finally {
      endRollout(registry, rollout, result);
    }
    emitPlanSnapshot(deps, store.getById(final.id) ?? final, result.status === 'completed' ? 'completed' : 'running');
    return `${outcome.summary}\n\n${result.summary}`;
  }

  if (final.status === 'rejected') {
    deps.pushUserNotice?.('The user rejected the plan; do not execute it. Propose a revised plan only if the goal still stands.');
    return outcome.summary;
  }

  // Deferred / timed out / edit rounds exhausted — the plan stays
  // `awaiting_approval`; execution resumes when approval arrives (the
  // store, not this turn, is the source of truth — spec.md §3).
  emitPlanSnapshot(deps, final, 'running');
  return `${outcome.summary}\n\nNothing was executed. The plan stays awaiting approval; execution begins once the user approves it. Continue with work that does not depend on it.`;
}

export function createPlanProposeTool(deps: CreatePlanToolDeps): AgentToolsBundle['tools'][string] {
  const store = deps.planStore ?? globalOpsPlanStore;
  const auditRecord = createAuditRecorder(deps);

  return tool({
    description: PLAN_PROPOSE_DESCRIPTION,
    inputSchema: jsonSchema<PlanProposeInput>(PLAN_PROPOSE_INPUT_SCHEMA),
    execute: async (input, options) => {
      const errors = validatePlanInput(input);
      // Fail before the user ever sees the card: an unequipped capability can
      // never execute, so making the model fix it now saves an approval round.
      const runner = deps.getRunner();
      if (errors.length === 0 && runner) {
        for (const step of input.steps) {
          if (step.invocation?.capabilityId && !runner.toolNameForCapability(step.invocation.capabilityId)) {
            errors.push(`Step ${step.id}: no equipped tool provides capability "${step.invocation.capabilityId}". Use the capability id of a tool you currently have.`);
          }
        }
      }
      // A group is expanded NOW, not at execution time: the card the user
      // approves names exactly the machines that will run, and a later change
      // to the group's membership cannot silently widen an approved rollout.
      const resolved = new Map<string, { hosts: string[]; labels: Record<string, string> }>();
      for (const step of input.steps) {
        const hosts = [...(step.hosts ?? [])];
        const labels: Record<string, string> = {};
        const group = step.group?.trim();
        if (group) {
          const targets = resolveFleetTargets(group);
          if (targets.length === 0) {
            errors.push(`Step ${step.id}: group "${group}" resolves to no hosts — check the path, or list the vault hosts to find the right group.`);
          } else {
            for (const target of targets) {
              if (hosts.includes(target.hostId)) continue;
              hosts.push(target.hostId);
              labels[target.hostId] = target.label;
            }
          }
        }
        resolved.set(step.id, { hosts, labels });
        // The canary must be one of the machines the step actually targets, or
        // it would silently never run.
        if (step.rollout) errors.push(...validateRolloutTargets(step.id, step.rollout, hosts));
      }
      if (errors.length > 0) {
        return `Plan not created — fix these problems and propose again:\n- ${errors.join('\n- ')}`;
      }

      const existing = store.get(deps.chatSessionId);
      if (existing && existing.status === 'executing') {
        const trulyRunning = existing.steps.some(step => step.status === 'running');
        if (trulyRunning) {
          return `Plan ${existing.id} is currently executing. Wait for it to finish, fail, or be stopped before proposing a new plan.`;
        }
        return `Plan ${existing.id} is paused after a step failure. Resume it with plan_resume (unfinished steps re-enter approval), or wait for it to be resumed before proposing a new plan.`;
      }
      // A halted rollback is finished by the NEW plan the model proposes; the
      // old one is closed out so the gate stops reporting it as in flight.
      if (existing && existing.status === 'rolling_back') {
        store.setPlanStatus(existing.id, 'rolled_back');
        auditRecord({
          kind: 'plan',
          planId: existing.id,
          status: 'rolled_back',
          message: 'Rollback superseded by a new plan.',
        });
      }

      const now = Date.now();
      const plan: OpsPlan = {
        id: `plan_${generateId()}`,
        chatSessionId: deps.chatSessionId,
        goal: input.goal.trim(),
        steps: input.steps.map((step) => {
          const targets = resolved.get(step.id) ?? { hosts: [...(step.hosts ?? [])], labels: {} };
          const labels = Object.keys(targets.labels).length ? targets.labels : undefined;
          return {
            id: step.id,
            title: step.title.trim(),
            ...(step.detail ? { detail: step.detail } : {}),
            hosts: targets.hosts,
            ...(labels ? { hostLabels: labels } : {}),
            ...(step.group?.trim() ? { group: step.group.trim() } : {}),
            status: 'pending' as const,
            dependsOn: step.dependsOn ?? [],
            invocation: {
              capabilityId: step.invocation!.capabilityId,
              args: step.invocation!.args ?? {},
            },
            ...(step.rollout ? { rollout: step.rollout } : {}),
          };
        }),
        status: 'awaiting_approval',
        createdAt: now,
        updatedAt: now,
      };
      store.set(plan);
      emitPlanSnapshot(deps, plan, 'running');
      auditRecord({
        kind: 'plan',
        planId: plan.id,
        status: plan.status,
        message: `Plan proposed: ${plan.goal} (${plan.steps.length} step(s), ${targetCount(plan)} host target(s))`,
      });

      return approveAndExecute(plan.id, deps, store, {
        messages: options.messages as ModelMessage[] | undefined,
        abortSignal: options.abortSignal,
      });
    },
  }) as AgentToolsBundle['tools'][string];
}

/** Provider-layer declaration so the self-written loop offers plan_propose to the model. */
export function planProposeDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: PLAN_PROPOSE_TOOL_NAME,
    description: PLAN_PROPOSE_DESCRIPTION,
    inputSchema: PLAN_PROPOSE_INPUT_SCHEMA,
  };
}

// --- plan_resume (spec.md §3.1 "Reconcile") ------------------------------------

export const PLAN_RESUME_TOOL_NAME = 'plan_resume';

const PLAN_RESUME_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const PLAN_RESUME_DESCRIPTION =
  'Resume the session\'s paused or interrupted plan. Use this after a restart (the boot reconcile marks interrupted steps failed) or after a step failure paused the plan. Failed and skipped steps return to pending and EVERY unfinished step re-enters user approval — pre-restart approvals and grants do not carry over, and nothing runs without a fresh approval. Already-completed steps are kept and never re-run.';

/** True when the plan died mid-run and its unfinished work can be re-armed. */
export function resumableSteps(plan: OpsPlan): PlanStep[] {
  return plan.steps.filter(step => step.status === 'failed' || step.status === 'skipped');
}

export function createPlanResumeTool(deps: CreatePlanToolDeps): AgentToolsBundle['tools'][string] {
  const store = deps.planStore ?? globalOpsPlanStore;
  const auditRecord = createAuditRecorder(deps);

  return tool({
    description: PLAN_RESUME_DESCRIPTION,
    inputSchema: jsonSchema<Record<string, never>>(PLAN_RESUME_INPUT_SCHEMA),
    execute: async (_input, options) => {
      const plan = store.get(deps.chatSessionId);
      if (!plan) {
        return 'No plan exists for this session — nothing to resume. Propose one with plan_propose if the goal still stands.';
      }
      if (plan.status === 'rolling_back' || plan.status === 'rolled_back') {
        return `Plan ${plan.id} is ${plan.status.replace('_', ' ')}; resuming it would re-run the change that failed. Rollback is a plan YOU propose: call plan_propose with the inverse operations for the hosts the rollout already changed.`;
      }
      if (plan.status === 'completed' || plan.status === 'rejected' || plan.status === 'aborted') {
        return `Plan ${plan.id} is ${plan.status}; it cannot be resumed. Propose a new plan if the goal still stands.`;
      }
      if (plan.status === 'executing' && plan.steps.some(step => step.status === 'running')) {
        return `Plan ${plan.id} is actively running right now; it cannot be resumed while steps are in flight.`;
      }
      const unfinished = plan.steps.filter(step =>
        step.status !== 'done' && step.status !== 'rejected');
      if (unfinished.length === 0) {
        return `Plan ${plan.id} has no unfinished steps — nothing to resume.`;
      }

      // Re-arm: failed/skipped steps go back to pending; approved steps keep
      // their status but their one-shot grants died with the old process, so
      // the fresh approval round below re-issues grants for ALL approved
      // steps (applyPlanAnswer stage 3). Nothing executes before the user
      // re-approves — resume is an affordance, never an auto-run.
      const reArmed = resumableSteps(plan);
      for (const step of reArmed) {
        store.setStepStatus(plan.id, step.id, 'pending');
      }
      store.setPlanStatus(plan.id, 'awaiting_approval');
      const current = store.getById(plan.id);
      if (current) emitPlanSnapshot(deps, current, 'running');
      auditRecord({
        kind: 'plan',
        planId: plan.id,
        status: 'awaiting_approval',
        message: reArmed.length
          ? `Plan resume: ${reArmed.length} step(s) re-enter approval (${reArmed.map(step => step.id).join(', ')}).`
          : 'Plan resume: unfinished steps re-enter approval.',
      });

      return approveAndExecute(plan.id, deps, store, {
        messages: options.messages as ModelMessage[] | undefined,
        abortSignal: options.abortSignal,
      });
    },
  }) as AgentToolsBundle['tools'][string];
}

/** Provider-layer declaration so the self-written loop offers plan_resume to the model. */
export function planResumeDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: PLAN_RESUME_TOOL_NAME,
    description: PLAN_RESUME_DESCRIPTION,
    inputSchema: PLAN_RESUME_INPUT_SCHEMA,
  };
}
