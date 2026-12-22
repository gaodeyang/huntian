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
 * `plan_resume` offers fresh approval for known failures. Interrupted writes
 * require reconciliation, and failed health checks are re-approved separately.
 */

import { jsonSchema, tool } from 'ai';
import type { ModelMessage } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import { redactSecretsForModel } from '../../../modelSecretRedaction';
import type { AIPermissionMode } from '../../../../types';
import { generateId } from '../../../../aiChatStreamingSupport';
import { requestInteraction as defaultRequestInteraction } from '../../../../shared/interaction/gate';
import type { InteractionScope } from '../../../../shared/interaction/types';
import type { AgentEvent } from '../../../types';
import type { AgentToolsBundle } from '../../../capabilityTools';
import {
  globalOpsPlanStore,
  sharedPlanGrantStore,
  OpsPlanStore,
  type OpsPlan,
  type PlanStep,
  type RolloutPolicy,
} from '../../../policy/planStore';
import { buildPlanApprovalRequest, applyPlanAnswer, requestPlanApproval, type PlanApprovalEvent } from '../../../policy/planApproval';
import { InMemoryPlanGrantStore } from '../../../policy/permissionEngine';
import type { AuditInput, AuditSink } from '../../../policy/auditLog';
import { resolveFleetTargets } from '../../../fleet/targetRegistry';
import type { FleetRolloutRegistry } from '../../../fleet/rolloutRegistry';
import {
  MAX_ROLLOUT_BATCH_SIZE,
  validateRolloutShape,
  validateRolloutTargets,
} from '../../../orchestration/rollout';
import { inspectUnknownStep } from '../../../orchestration/planInspection';
import { recheckBatch, type RecheckOptions } from '../../../orchestration/planRecheck';
import { getPlanRecovery, preparePlanReview, recoveryGuidance } from '../../../orchestration/planRecovery';
import { getPlanReconcileReports } from '../../../orchestration/planReconcile';
import { getGlobalPlanPersistence } from '../../../policy/planPersistence';
import { executeFleetPlan } from '../../../orchestration/planExecution';
import {
  planItems,
  type RolloutGateRequest,
  type StepSessionResolution,
} from '../../../orchestration/waveScheduler';
import type { ToolRunner } from '../toolExecutor';

export const PLAN_PROPOSE_TOOL_NAME = 'plan_propose';

export interface PlanProposeStepInput {
  verifyCommand?: string;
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
          verifyCommand: { type: 'string', minLength: 1, description: 'Optional postcondition command for one explicit host. Runs as a separate approved step after this step. Requires fresh exit code 0.' },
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
  'Propose a multi-step operations plan for explicit user approval. Every step freezes the exact invocation (capabilityId + args) that will run; the user approves, edits, or rejects each step individually, and only approved steps execute — through the plan scheduler, in dependency order, without further approval prompts. A step may target a whole fleet: name its hosts (or a vault group) and add a rollout policy to release them in batches, canary first, behind a health gate. While a plan is active, direct write-tool calls are blocked: put all write work into plan steps. Read-only tools stay available. If a step fails the plan pauses and the failure is reported here; ask whether to resume for fresh approval or end the plan in the chat banner. Do not call plan_propose again while paused. A rollout that asked for a rollback halts and reports the hosts it already changed — you then propose the inverse operations as a new plan; nothing is ever undone automatically.';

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
    if (step.verifyCommand !== undefined && (typeof step.verifyCommand !== 'string' || !step.verifyCommand.trim()
      || step.hosts?.length !== 1 || typeof step.hosts[0] !== 'string' || !step.hosts[0].trim() || step.group || step.rollout?.onFailure === 'continue'
      || input.steps.some(other => other.id === step.id + ':verify') || step.verifyCommand.trim() === String(invocation?.args?.command ?? '').trim() || step.verifyCommand.includes('\0'))) {
      errors.push('Verification needs one explicit host, a distinct command and an unused :verify step id.');
    }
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
  inspectTitle?: string;
  probeTitle?: string;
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

function emitPlanSnapshot(
  deps: CreatePlanToolDeps,
  plan: OpsPlan,
  status: 'running' | 'completed' | 'failed' | 'stopped',
): void {
  deps.emit({
    id: `plan-update-${plan.id}-${generateId()}`,
    type: 'plan_update',
    planId: plan.id,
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
  if (outcome.status === 'cancelled' || toolOptions.abortSignal?.aborted) {
    if (final && final === outcome.plan) emitPlanSnapshot(deps, final, 'stopped');
    return outcome.summary;
  }
  if (!final || final !== outcome.plan) return outcome.summary;

  if (final.status === 'approved') return executeApproved(final, outcome.summary, deps, store, toolOptions);

  emitPlanSnapshot(deps, final, 'stopped');
  if (final.status === 'aborted') {
    (deps.grants ?? sharedPlanGrantStore).revokePlan(planId);
    return 'The remaining steps were rejected. The plan ended without repeating or undoing completed work.';
  }
  if (final.status === 'rejected') {
    deps.pushUserNotice?.('The user rejected the plan; do not execute it. Propose a revised plan only if the goal still stands.');
    return outcome.summary;
  }

  // Deferred / timed out / edit rounds exhausted — the plan stays
  // `awaiting_approval`; execution resumes when approval arrives (the
  // store, not this turn, is the source of truth — spec.md §3).
  return `${outcome.summary}\n\nNothing was executed. The plan stays awaiting approval; execution begins once the user approves it. Continue with work that does not depend on it.`;
}

async function executeApproved(
  final: OpsPlan, approvalSummary: string, deps: CreatePlanToolDeps, store: OpsPlanStore, toolOptions: GateToolOptions,
): Promise<string> {
  if (store.getById(final.id) !== final || toolOptions.abortSignal?.aborted || foreignOwner(final)) {
    return 'Plan changed or stopped before dispatch.';
  }
  const audit = deps.audit;
  // The runner check passed at validation; re-read because turns differ.
  const executor = deps.getRunner();
  if (!executor) {
    emitPlanSnapshot(deps, final, 'failed');
    return `${approvalSummary}\n\nPlan approved but no tool runner is available in this turn; execution did not start.`;
  }
  const turnSignal = toolOptions.abortSignal ?? new AbortController().signal;
  const { result } = await executeFleetPlan(final, {
    runner: executor,
    store,
    chatSessionId: deps.chatSessionId,
    turnId: deps.turnId ?? '',
    permissionMode: deps.permissionMode,
    signal: turnSignal,
    stepMessages: toolOptions.messages ?? [],
    emit: deps.emit,
    ...(deps.rollouts ? { registry: deps.rollouts } : {}),
    ...(audit ? { audit } : {}),
    ...(deps.turnId ? { auditTurnId: deps.turnId } : {}),
    ...(deps.resolveSession ? { resolveSession: deps.resolveSession } : {}),
    ...(deps.maxConcurrency !== undefined ? { maxConcurrency: deps.maxConcurrency } : {}),
    ...(deps.requestGateApproval ? { requestGateApproval: deps.requestGateApproval } : {}),
    ...(deps.releaseSessions ? { releaseSessions: deps.releaseSessions } : {}),
  });
  const current = store.getById(final.id);
  if (current) {
    const status = result.status === 'aborted' ? 'stopped'
      : result.status === 'completed' && !result.degraded.length ? 'completed' : 'failed';
    emitPlanSnapshot(deps, current, status);
  }
  return `${approvalSummary}\n\n${result.summary}`;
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
          if (step.verifyCommand && !runner.toolNameForCapability('terminal.execute')) errors.push('Verification requires terminal.execute.');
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

      if (options.abortSignal?.aborted || store.isEnding(deps.chatSessionId)) return 'Plan creation cancelled.';
      const existing = store.get(deps.chatSessionId);
      if (existing && existing.status === 'executing') {
        const trulyRunning = existing.steps.some(step => step.status === 'running');
        if (trulyRunning) {
          return `Plan ${existing.id} is currently executing. Wait for it to finish, fail, or be stopped before proposing a new plan.`;
        }
        const recovery = getPlanRecovery(existing);
        if (recovery) return recoveryGuidance(recovery);
        return `Plan ${existing.id} is paused after a step failure. Do not retry or propose a replacement while paused. Explain the failure and ask the user to choose: resume with plan_resume for fresh approval of unfinished steps, or end the paused plan in the chat banner before proposing a new plan. Ending does not roll back changes.`;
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
      const withCheck = new Set(input.steps.filter(step => step.verifyCommand).map(step => step.id));
      const plan: OpsPlan = {
        id: `plan_${generateId()}`,
        chatSessionId: deps.chatSessionId,
        goal: input.goal.trim(),
        steps: input.steps.flatMap((step): PlanStep[] => {
          const targets = resolved.get(step.id) ?? { hosts: [...(step.hosts ?? [])], labels: {} };
          const labels = Object.keys(targets.labels).length ? targets.labels : undefined;
          const action: PlanStep = {
            id: step.id,
            title: step.title.trim(),
            ...(step.detail ? { detail: step.detail } : {}),
            hosts: targets.hosts,
            ...(labels ? { hostLabels: labels } : {}),
            ...(step.group?.trim() ? { group: step.group.trim() } : {}),
            status: 'pending' as const,
            dependsOn: (step.dependsOn ?? []).map(id => withCheck.has(id) ? id + ':verify' : id),
            invocation: {
              capabilityId: step.invocation!.capabilityId,
              args: step.invocation!.args ?? {},
            },
            ...(step.rollout ? { rollout: step.rollout } : {}),
          };
          if (!step.verifyCommand) return [action];
          return [action, {
            id: step.id + ':verify', verifyAfter: step.id, title: step.title.trim(), hosts: [...targets.hosts],
            dependsOn: [step.id], status: 'pending',
            invocation: { capabilityId: 'terminal.execute', args: { command: step.verifyCommand.trim() } },
          }];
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

export interface PlanResumeInput {
  repair?: { planId: string; version: number; stepId: string; command: string; reason: string };
}

const PLAN_RESUME_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    repair: {
      type: 'object', additionalProperties: false,
      description: 'Only on request to revise a known failed terminal step. Use current planId and version. Explain the change and provide the full replacement command for the same targets. Never supply this for unknown outcomes or health gates.',
      required: ['planId', 'version', 'stepId', 'command', 'reason'],
      properties: {
        planId: { type: 'string' }, version: { type: 'integer', minimum: 1 }, stepId: { type: 'string' },
        command: { type: 'string', minLength: 1 }, reason: { type: 'string', minLength: 1, maxLength: 500 },
      },
    },
  },
  additionalProperties: false,
};

const PLAN_RESUME_DESCRIPTION =
  'Resume a paused plan only at the user\'s request. Every unfinished step re-enters user approval. Completed steps are never repeated. Unknown outcomes block replay; for eligible file operations only a separately approved metadata inspection is available. A failed command health gate offers only the probe; ask separately before continuing remaining batches.';

function foreignOwner(plan: OpsPlan): boolean {
  return getGlobalPlanPersistence()?.getOwnership(plan.chatSessionId).state === 'read-only'
    || getPlanReconcileReports().some(report => report.liveOwner && report.planId === plan.id && report.chatSessionId === plan.chatSessionId);
}

/** Keep the failed plan authoritative until the operator accepts the exact replacement. */
async function reviewRepair(
  patch: PlanResumeInput['repair'], plan: OpsPlan, deps: CreatePlanToolDeps,
  store: OpsPlanStore, options: GateToolOptions,
): Promise<string> {
  const version = plan.revisions?.at(-1)?.version ?? 1;
  const step = plan.steps.find(item => item.id === patch?.stepId);
  const before = step?.invocation?.args.command;
  if (!patch || typeof patch !== 'object' || Object.keys(patch).some(k => !['planId', 'version', 'stepId', 'command', 'reason'].includes(k))
    || patch.planId !== plan.id || patch.version !== version || plan.status !== 'executing' || getPlanRecovery(plan)
    || !step || step.status !== 'failed' || step.invocation?.capabilityId !== 'terminal.execute' || step.restore
    || typeof before !== 'string' || typeof patch.command !== 'string' || !patch.command.trim() || patch.command.includes('\0')
    || before.trim() === patch.command.trim() || typeof patch.reason !== 'string' || !patch.reason.trim() || patch.reason.length > 500
    || plan.steps.some(s => (s.status === 'done' || s.verifyAfter === step.id)
      && typeof s.invocation?.args.command === 'string' && s.invocation.args.command.trim() === patch.command.trim())
    || !deps.getRunner()?.toolNameForCapability('terminal.execute')) {
    return 'Repair unavailable or stale. Only a known failed terminal command can be revised. Nothing executed.';
  }
  const review = preparePlanReview(plan);
  const revision = {
    version: version + 1, at: Date.now(), reason: redactSecretsForModel(patch.reason.trim()),
    completed: plan.steps.filter(item => item.status === 'done').map(item => item.id),
    changes: [{ stepId: step.id, before: redactSecretsForModel(before), after: redactSecretsForModel(patch.command) }],
  };
  const invocation = { ...step.invocation, args: { ...step.invocation.args, command: patch.command } };
  review.steps = review.steps.map(item => item.id === step.id ? { ...item, invocation } : item);
  review.revisions = [...(plan.revisions ?? []), revision];
  const request = buildPlanApprovalRequest(review, { turnId: deps.turnId, scope: deps.scope });
  const grants = deps.grants ?? sharedPlanGrantStore;
  grants.revokePlan(plan.id);
  const record = createAuditRecorder(deps);
  const link = { planId: plan.id, stepId: step.id };
  record({ ...link, kind: 'plan', message: 'Proposed revision v' + revision.version });
  const answer = await (deps.requestInteraction ?? defaultRequestInteraction)({ ...request, allowDefer: false, revision });
  const accepted = answer.status === 'answered' && answer.interactionId === request.interactionId
    && !Object.keys(answer.edits ?? {}).length && request.steps?.every(item => answer.decisions?.[item.id] === 'approved')
    && Object.keys(answer.decisions ?? {}).length === request.steps.length;
  if (!accepted || options.abortSignal?.aborted || store.get(plan.chatSessionId) !== plan || foreignOwner(plan) || store.isEnding(plan.chatSessionId)) {
    record({ ...link, kind: 'approval', message: 'Revision v' + revision.version + ' not applied.' });
    return 'Revision not approved in full or plan changed. Original plan unchanged. Do not retry.';
  }
  // Stage decisions outside the live store so no transient approved state releases ownership.
  const staged = new OpsPlanStore();
  staged.set(review);
  const stagedGrants = new InMemoryPlanGrantStore();
  const outcome = await applyPlanAnswer(plan.id, answer, { planStore: staged, grants: stagedGrants });
  if (outcome.plan?.status !== 'approved') return 'Revision not approved.';
  const revised: OpsPlan = { ...outcome.plan, status: 'executing' };
  const current = () => !options.abortSignal?.aborted && !foreignOwner(plan) && !store.isEnding(plan.chatSessionId);
  if (!current() || store.get(plan.chatSessionId) !== plan) return 'Revision stopped before execution.';
  const persistence = store === globalOpsPlanStore ? getGlobalPlanPersistence() : undefined;
  if (persistence && !await persistence.saveRevision(plan, revised)) return 'Revision could not be saved. No steps ran.';
  if (store.get(plan.chatSessionId) !== plan) return 'Plan changed. No steps ran.';
  store.set(revised);
  if (!current() || store.get(plan.chatSessionId) !== revised) return 'Revision stopped before execution.';
  grants.takeApprovedPlan(plan.id, stagedGrants);
  record({ ...link, kind: 'approval', status: 'approved', message: 'Approved revision v' + revision.version });
  emitPlanSnapshot(deps, revised, 'running');
  try { return await executeApproved(revised, outcome.summary, deps, store, options); }
  finally { grants.revokePlan(plan.id); }
}

export function createPlanResumeTool(deps: CreatePlanToolDeps): AgentToolsBundle['tools'][string] {
  const store = deps.planStore ?? globalOpsPlanStore;
  const auditRecord = createAuditRecorder(deps);

  return tool({
    description: PLAN_RESUME_DESCRIPTION,
    inputSchema: jsonSchema<PlanResumeInput>(PLAN_RESUME_INPUT_SCHEMA),
    execute: async (input, options) => {
      const plan = store.get(deps.chatSessionId);
      if (store.isEnding(deps.chatSessionId)) return 'Plan is ending; do not resume.';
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

      if (foreignOwner(plan)) return 'Another window owns this plan. This window is read-only.';
      if (options.abortSignal?.aborted) return 'Turn stopped. No steps were resumed.';
      const recovery = getPlanRecovery(plan);
      const grants = deps.grants ?? sharedPlanGrantStore;
      if (!input || typeof input !== 'object' || Array.isArray(input) || Object.keys(input).some(k => k !== 'repair')) {
        return 'Invalid resume arguments. Nothing executed.';
      }
      if ('repair' in input) {
        return reviewRepair(input.repair, plan, deps, store, {
          messages: options.messages as ModelMessage[], abortSignal: options.abortSignal,
        });
      }
      grants.revokePlan(plan.id);
      if (recovery?.kind === 'unknown' && !recovery.inspection) return recoveryGuidance(recovery);
      if (recovery) {
        const runner = deps.getRunner();
        const capability = recovery.kind === 'verify' ? 'terminal.execute' : 'sftp.stat';
        if (!runner?.toolNameForCapability(capability)) return 'Check unavailable. No changes executed.';
        const signal = options.abortSignal ?? new AbortController().signal;
        const check: Omit<RecheckOptions, 'recovery'> = {
          plan, store, grants, audit: deps.audit,
          canProceed: () => !signal.aborted && !foreignOwner(plan),
          request: deps.requestInteraction, approval: { turnId: deps.turnId, scope: deps.scope },
          execution: async () => ({
            runner, chatSessionId: deps.chatSessionId, turnId: deps.turnId ?? '', signal,
            permissionMode: deps.permissionMode, registry: deps.rollouts, resolveSession: deps.resolveSession,
            releaseSessions: deps.releaseSessions, maxConcurrency: deps.maxConcurrency,
            audit: deps.audit, auditTurnId: deps.turnId, stepMessages: options.messages as ModelMessage[],
          }),
        };
        if (recovery.kind === 'unknown') {
          const evidence = await inspectUnknownStep({ ...check, recovery, title: deps.inspectTitle });
          const observations = evidence.map(item => ({
            hostId: item.hostId, observed: item.kind === 'directory' ? 'directory present' : item.kind, size: item.size,
          }));
          return `Original outcome unknown. This check did not repeat the write. Do not retry or resume. Metadata only: ${JSON.stringify(observations)}`;
        }
        const result = await recheckBatch({ ...check, recovery, title: deps.probeTitle });
        const next = store.getById(plan.id);
        if (next && result.passed) emitPlanSnapshot(deps, next, next.status === 'completed' ? 'completed' : 'stopped');
        return result.summary;
      }

      store.set(preparePlanReview(plan));
      const current = store.getById(plan.id);
      if (current) emitPlanSnapshot(deps, current, 'running');
      auditRecord({
        kind: 'plan',
        planId: plan.id,
        status: 'awaiting_approval',
        message: `Plan resume: ${unfinished.length} step(s) re-enter approval (${unfinished.map(step => step.id).join(', ')}).`,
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
