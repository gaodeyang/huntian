/**
 * The shared tool executor for the policy-ops backend.
 *
 * Extracted from the loop so the wave scheduler replays approved plan steps
 * through the exact same path — capability dispatch, schema validation,
 * middleware chain (permission evaluation, eviction, audit) — as a live model
 * tool call (spec.md §3.1). The only difference is `call.plan`: scheduler
 * replays carry the frozen-invocation grant key the engine spends at stage 4.
 */

import type { ModelMessage } from 'ai';
import type { LanguageModelV4ToolResultOutput } from '@ai-sdk/provider';
import { asSchema } from '@ai-sdk/provider-utils';
import type { FlexibleSchema, ValidationResult } from '@ai-sdk/provider-utils';
import type { JSONValue } from '@ai-sdk/provider';

import type { AIPermissionMode } from '../../../types';
import type { AgentToolContext } from '../../runtimeContext';
import {
  formatToolErrorContent,
  isToolResultError,
} from '../../../aiChatStreamingSupport';
import { resolveCapabilityId } from '../../permissionGrants';
import { previewToolResult } from '../../toolResultDedup';
import type { AgentToolSpec } from '../../capabilityTools';
import type { ExternalToolBinding } from '../../externalTools/types';
import type { MiddlewareChain } from '../../middleware/chain';
import type { ActingContext, ActingOutcome } from '../../middleware/types';
import type { PlanGrantKey } from '../../policy/permissionEngine';

export interface RunnerToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  /** Set by the loop's stream parser when JSON.parse(input) failed. */
  malformed?: boolean;
  /** Present on scheduler replays of an approved plan step. */
  plan?: PlanGrantKey;
}

/**
 * The slice of a tools bundle the runner needs.
 *
 * The chat's bundle is the whole policy-ops surface — the model-facing meta
 * tools, the equipped-tool set, the live external pool. A plan that nobody
 * asked a model about needs none of that: the fleet panel's bundle is the
 * catalog alone, so the runner can replay a frozen invocation without a
 * model, a memory or an approval gate in the way.
 */
export interface RunnerToolsBundle {
  toolsContext: Record<string, AgentToolContext>;
  specByToolName: Map<string, AgentToolSpec>;
  /** The callable tool map for the current equipped set. */
  buildTools(): Record<string, unknown>;
  /** The tool exists (a catalog capability, or a harness meta tool). */
  isKnownTool(toolName: string): boolean;
  externalBindingFor?(toolName: string): ExternalToolBinding | undefined;
  externalToolNameForCapability?(capabilityId: string): string | undefined;
}

export interface ToolRunnerDeps {
  chain: MiddlewareChain;
  translate?: (key: string) => string;
  onExecution?: (phase: 'start' | 'end', call: Pick<RunnerToolCall, 'toolCallId' | 'toolName'>, hostId?: string) => void;
  toolsBundle: RunnerToolsBundle;
  signal: AbortSignal;
  chatSessionId: string;
  turnId: string;
  permissionMode: AIPermissionMode;
  /** Set when the runner executes a subagent's calls (spec.md §7). */
  subagentId?: string;
  /** Resolves host/session targets from tool args for permission rule matching. */
  resolveTarget?: (args: Record<string, unknown>) => {
    sessionId?: string;
    hostId?: string;
    hostname?: string;
  };
}

export interface ToolEntry {
  inputSchema?: unknown;
  execute?: (input: never, options: never) => unknown;
}

export interface ToolRunner {
  lookupToolEntry(toolName: string): ToolEntry | undefined;
  /** Validate + execute, without the middleware chain. */
  executeToolCall(call: RunnerToolCall, stepMessages: ModelMessage[]): Promise<ActingOutcome>;
  /** The full acting path: chain.runOnActing around executeToolCall. */
  runToolCall(
    call: RunnerToolCall,
    stepMessages: ModelMessage[],
    stepNumber: number,
  ): Promise<ActingOutcome>;
  /** Reverse catalog lookup — plan invocations freeze capability ids, tools are keyed by name. */
  toolNameForCapability(capabilityId: string): string | undefined;
}

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
}

export function createToolRunner(deps: ToolRunnerDeps): ToolRunner {
  const { chain, toolsBundle, signal, chatSessionId, turnId, permissionMode } = deps;
  const { toolsContext, specByToolName } = toolsBundle;
  const resolveTarget: NonNullable<ToolRunnerDeps['resolveTarget']> = deps.resolveTarget
    ?? ((args: Record<string, unknown>) => ({
      sessionId: typeof args.sessionId === 'string' ? args.sessionId : undefined,
    }));

  // The equipped set is mutable mid-turn (spec.md §6), so the callable tool
  // map is read from the bundle on every lookup — a tool whose group was
  // deactivated stops executing immediately.
  const lookupToolEntry = (toolName: string): ToolEntry | undefined =>
    toolsBundle.buildTools()[toolName] as ToolEntry | undefined;

  const unavailableMessage = (toolName: string): string => {
    if (toolsBundle.isKnownTool(toolName)) {
      return `Tool "${toolName}" is not equipped. Call list_equipped_tools to see the active groups, or reset_equipped_tools to equip the group that provides it.`;
    }
    return `Unknown tool "${toolName}". List the available tools and choose one of them.`;
  };

  const executeToolCall = async (
    call: RunnerToolCall,
    stepMessages: ModelMessage[],
  ): Promise<ActingOutcome> => {
    const toolEntry = lookupToolEntry(call.toolName);
    if (!toolEntry?.execute) {
      const preview = unavailableMessage(call.toolName);
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }

    const schema = toolEntry.inputSchema != null
      ? asSchema(toolEntry.inputSchema as FlexibleSchema<unknown>)
      : undefined;
    const validation: ValidationResult<unknown> = schema?.validate
      ? await schema.validate(call.args)
      : { success: true, value: call.args };
    if (validation.success === false) {
      const preview = formatToolErrorContent(validation.error, 'Tool input validation failed.');
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }

    // Validation can yield after approval. Never dispatch a stopped turn's call.
    if (signal.aborted) {
      const reason = 'Tool call cancelled.';
      return { output: { type: 'execution-denied', reason }, isError: true, preview: reason };
    }

    // Meta tools such as ask_user and plan_propose can contain entire approval
    // cycles. Time only concrete catalog invocations, after validation and ASK.
    const started = specByToolName.has(call.toolName) ? Date.now() : undefined;
    const timing = () => started == null ? {} : { executionMs: Math.max(0, Date.now() - started) };
    const execution = started != null && deps.onExecution
      ? { toolName: call.toolName, toolCallId: call.toolCallId } : undefined;
    if (execution) deps.onExecution?.('start', execution, deps.resolveTarget?.(call.args).hostId);
    try {
      let result = await (toolEntry.execute as (
        args: Record<string, unknown>,
        options: { toolCallId: string; messages: ModelMessage[]; abortSignal?: AbortSignal; context: AgentToolContext },
      ) => Promise<unknown>)(validation.value as Record<string, unknown>, {
        toolCallId: call.toolCallId,
        messages: stepMessages,
        abortSignal: signal,
        context: toolsContext[call.toolName],
      });
      if (isAsyncIterable(result)) {
        let last: unknown;
        for await (const chunk of result) last = chunk;
        result = last;
      }
      const isError = isToolResultError(result);
      const output: LanguageModelV4ToolResultOutput = typeof result === 'string'
        ? { type: isError ? 'error-text' : 'text', value: result }
        : { type: isError ? 'error-json' : 'json', value: result as JSONValue };
      return { ...timing(), output, isError, preview: previewToolResult(result) };
    } catch (err) {
      const preview = signal.aborted ? 'Tool call cancelled.' : formatToolErrorContent(err);
      return { ...timing(), output: { type: 'error-text', value: preview }, isError: true, preview };
    } finally {
      if (execution) deps.onExecution?.('end', execution);
    }
  };

  const runToolCall = async (
    call: RunnerToolCall,
    stepMessages: ModelMessage[],
    stepNumber: number,
  ): Promise<ActingOutcome> => {
    // Malformed calls never reach the permission gate — nothing would execute.
    if (call.malformed) {
      const preview = 'Tool call arguments were not valid JSON and the tool was not executed.';
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }
    if (!lookupToolEntry(call.toolName)?.execute) {
      const preview = unavailableMessage(call.toolName);
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }
    const spec = specByToolName.get(call.toolName);
    // An external tool (MCP server or plugin contribution) has no catalog
    // spec: its synthetic capability id names it in permission rules, and
    // the external flag gives it the conservative default self-check.
    const external = toolsBundle.externalBindingFor?.(call.toolName);
    const actingContext: ActingContext = {
      call: {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        args: call.args,
        capabilityId: spec?.capabilityId ?? external?.capabilityId ?? resolveCapabilityId(call.toolName),
        policy: spec?.policy ?? (external ? { write: external.policy.write } : undefined),
        ...(external ? { external: true } : {}),
        target: resolveTarget(call.args),
        ...(call.plan ? { plan: call.plan } : {}),
      },
      stepNumber,
      stepMessages,
      chatSessionId,
      turnId,
      abortSignal: signal,
      permissionMode,
      ...(deps.subagentId ? { subagentId: deps.subagentId } : {}),
    };
    const invoke = (ctx: ActingContext, attempt: RunnerToolCall) =>
      chain.runOnActing(ctx, () => executeToolCall(attempt, stepMessages));
    let result = await invoke(actingContext, call);
    const retryable = !call.plan && !external && spec?.policy.write === false
      && (spec.capabilityId === 'sftp.stat' || spec.capabilityId === 'sftp.list')
      && typeof call.args.sessionId === 'string' && !!call.args.sessionId;
    if (retryable && result.executionMs !== undefined && !signal.aborted && result.isError && result.output.type !== 'execution-denied'
      && /\b(ECONNRESET|ETIMEDOUT|EAI_AGAIN)\b/.test(result.preview)
      && !/denied|permission|cancel|auth|forbidden/i.test(result.preview)) {
      // Never reuse a mirrored ASK or bypass a changed permission/target.
      await new Promise(resolve => setTimeout(resolve, 250));
      const target = resolveTarget(call.args);
      const prior = actingContext.call.target;
      if (!signal.aborted && !!target.hostId && target.sessionId === call.args.sessionId
        && target.sessionId === prior?.sessionId && target.hostId === prior?.hostId
        && target.hostname === prior?.hostname && specByToolName.get(call.toolName) === spec
        && !toolsBundle.externalBindingFor?.(call.toolName)) {
        const toolCallId = call.toolCallId + ':retry:' + crypto.randomUUID();
        const retried = await invoke({ ...actingContext, call: { ...actingContext.call, toolCallId, target } }, { ...call, toolCallId });
        result = { ...retried, executionMs: (result.executionMs ?? 0) + (retried.executionMs ?? 0) };
      }
    }
    if (result.isError && result.output.type !== 'execution-denied' && !signal.aborted
      && /\b(ETIMEDOUT|timeout|timed out)\b|超时/i.test(result.preview)) {
      const label = deps.translate?.('ai.plan.toolTimeout') ?? 'Tool response timed out. Check the actual outcome.';
      return { ...result, preview: label + ' ' + result.preview };
    }
    return result;
  };

  const toolNameForCapability = (capabilityId: string): string | undefined => {
    for (const [toolName, spec] of specByToolName) {
      if (spec.capabilityId === capabilityId) return toolName;
    }
    // An external tool's capability id is synthetic (mcp:<server>.<tool>),
    // so only the external pool can resolve it.
    return toolsBundle.externalToolNameForCapability?.(capabilityId);
  };

  return { lookupToolEntry, executeToolCall, runToolCall, toolNameForCapability };
}
