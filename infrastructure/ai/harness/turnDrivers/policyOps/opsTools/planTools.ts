/**
 * `plan_propose` — the plan-first gate's model-facing tool
 * (docs/huntian/spec.md §3, interactions.md §5.3).
 *
 * Harness-local meta tool like ask_user: never a catalog capability, so
 * codegen and other agent surfaces do not see it. One call covers the whole
 * gate cycle — validate → store the plan as `awaiting_approval` → raise the
 * approval card (re-raised while edited steps cycle back through approval) →
 * on approval hand the frozen invocations to the wave scheduler, which runs
 * them through the shared ToolRunner and spends the one-shot plan grants.
 * The scheduler's summary becomes the tool result, so a failure returns to
 * the model as an ordinary observation and it can propose a repair.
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
import type { CattyToolsBundle } from '../../../capabilityTools';
import {
  globalOpsPlanStore,
  type OpsPlan,
  type OpsPlanStore,
  type PlanStep,
} from '../../../policy/planStore';
import { requestPlanApproval, type PlanApprovalEvent } from '../../../policy/planApproval';
import type { InMemoryPlanGrantStore } from '../../../policy/permissionEngine';
import type { AuditInput, AuditSink } from '../../../policy/auditLog';
import {
  executePlan,
  planItems,
  type StepSessionResolution,
  type WaveStepEvent,
} from '../../../orchestration/waveScheduler';
import type { ToolRunner } from '../toolExecutor';

export const PLAN_PROPOSE_TOOL_NAME = 'plan_propose';

export interface PlanProposeStepInput {
  id: string;
  title: string;
  detail?: string;
  hosts?: string[];
  dependsOn?: string[];
  invocation?: { capabilityId: string; args?: Record<string, unknown> };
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
            description: 'Target session ids, host ids, or hostnames. The scheduler binds the step to an open session for the first host.',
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
        },
        required: ['id', 'title', 'invocation'],
      },
    },
  },
  required: ['goal', 'steps'],
  additionalProperties: false,
};

const PLAN_PROPOSE_DESCRIPTION =
  'Propose a multi-step operations plan for explicit user approval. Every step freezes the exact invocation (capabilityId + args) that will run; the user approves, edits, or rejects each step individually, and only approved steps execute — through the plan scheduler, in dependency order, without further approval prompts. While a plan is active, direct write-tool calls are blocked: put all write work into plan steps. Read-only tools stay available. If a step fails the plan pauses and the failure is reported here; propose a repair by editing the failed step, which re-enters approval.';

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

export function createPlanProposeTool(deps: CreatePlanToolDeps): CattyToolsBundle['tools'][string] {
  const store = deps.planStore ?? globalOpsPlanStore;
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  const maxApprovalRounds = deps.maxApprovalRounds ?? 3;
  const audit = deps.audit;
  const auditRecord = (input: AuditInput) => {
    audit?.record(deps.chatSessionId, {
      ...(deps.turnId ? { turnId: deps.turnId } : {}),
      ...input,
    });
  };

  const emitPlanSnapshot = (plan: OpsPlan, status: 'running' | 'completed') => {
    deps.emit({
      id: `plan-update-${plan.id}-${generateId()}`,
      type: 'plan_update',
      itemId: `plan_${plan.id}`,
      status,
      items: planItems(plan),
    } as AgentEvent);
  };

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
      if (errors.length > 0) {
        return `Plan not created — fix these problems and propose again:\n- ${errors.join('\n- ')}`;
      }

      const existing = store.get(deps.chatSessionId);
      if (existing && existing.status === 'executing') {
        return `Plan ${existing.id} is currently executing. Wait for it to finish, fail, or be stopped before proposing a new plan.`;
      }

      const now = Date.now();
      const plan: OpsPlan = {
        id: `plan_${generateId()}`,
        chatSessionId: deps.chatSessionId,
        goal: input.goal.trim(),
        steps: input.steps.map(step => ({
          id: step.id,
          title: step.title.trim(),
          ...(step.detail ? { detail: step.detail } : {}),
          hosts: step.hosts ?? [],
          status: 'pending' as const,
          dependsOn: step.dependsOn ?? [],
          invocation: {
            capabilityId: step.invocation!.capabilityId,
            args: step.invocation!.args ?? {},
          },
        })),
        status: 'awaiting_approval',
        createdAt: now,
        updatedAt: now,
      };
      store.set(plan);
      emitPlanSnapshot(plan, 'running');
      auditRecord({
        kind: 'plan',
        planId: plan.id,
        status: plan.status,
        message: `Plan proposed: ${plan.goal} (${plan.steps.length} step(s))`,
      });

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
      let outcome = await requestPlanApproval(plan.id, approvalDeps, approvalOptions);
      for (let round = 1; round < maxApprovalRounds; round += 1) {
        if (outcome.status !== 'answered') break;
        const current = store.getById(plan.id);
        if (!current || current.status !== 'awaiting_approval') break;
        outcome = await requestPlanApproval(plan.id, approvalDeps, approvalOptions);
      }

      const final = store.getById(plan.id);
      if (!final) return outcome.summary;

      if (final.status === 'approved') {
        // The runner check passed at validation; re-read because turns differ.
        const executor = deps.getRunner();
        if (!executor) {
          return `${outcome.summary}\n\nPlan approved but no tool runner is available in this turn; execution did not start.`;
        }
        const result = await executePlan(final.id, {
          runner: executor,
          stepMessages: (options.messages ?? []) as ModelMessage[],
          emit: deps.emit,
          chatSessionId: deps.chatSessionId,
          turnId: deps.turnId ?? '',
          permissionMode: deps.permissionMode,
          signal: options.abortSignal ?? new AbortController().signal,
          planStore: store,
          ...(deps.resolveSession ? { resolveSession: deps.resolveSession } : {}),
          ...(audit
            ? {
              onStepEvent: (event: WaveStepEvent) => {
                auditRecord(event.type === 'step-start'
                  ? {
                    kind: 'step-start',
                    planId: event.planId,
                    stepId: event.stepId,
                    ...(event.title ? { message: event.title } : {}),
                    ...(event.capabilityId ? { capabilityId: event.capabilityId } : {}),
                  }
                  : {
                    kind: 'step-end',
                    planId: event.planId,
                    stepId: event.stepId,
                    ...(event.status ? { status: event.status } : {}),
                    ...(event.reason ? { message: event.reason } : {}),
                    ...(event.durationMs !== undefined ? { durationMs: event.durationMs } : {}),
                  });
              },
            }
            : {}),
        });
        emitPlanSnapshot(store.getById(final.id) ?? final, result.status === 'completed' ? 'completed' : 'running');
        return `${outcome.summary}\n\n${result.summary}`;
      }

      if (final.status === 'rejected') {
        deps.pushUserNotice?.('The user rejected the plan; do not execute it. Propose a revised plan only if the goal still stands.');
        return outcome.summary;
      }

      // Deferred / timed out / edit rounds exhausted — the plan stays
      // `awaiting_approval`; execution resumes when approval arrives (the
      // store, not this turn, is the source of truth — spec.md §3).
      emitPlanSnapshot(final, 'running');
      return `${outcome.summary}\n\nNothing was executed. The plan stays awaiting approval; execution begins once the user approves it. Continue with work that does not depend on it.`;
    },
  }) as CattyToolsBundle['tools'][string];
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
