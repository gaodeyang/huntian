import type { ModelMessage, SystemModelMessage } from 'ai';
import type {
  LanguageModelV4,
  LanguageModelV4FunctionTool,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import type { ProviderOptions } from '@ai-sdk/provider-utils';

import type { AgentEvent } from '../../types';
import type { AIPermissionMode, ChatMessage } from '../../../types';
import type { AgentRuntimeContext } from '../../runtimeContext';
import type { TurnDriverContext, TurnUiCallbacks } from '../types';
import { classifyError, isInvalidAnthropicThinkingSignatureError, isRequestTooLargeError } from '../../../errorClassifier';
import {
  createAgentAnthropicSignatureRetryError,
  createAgentRequestTooLargeRetryError,
} from '../../../requestTooLargeRetry';
import {
  extractProviderContinuationFromRawChunk,
  mergeProviderContinuation,
  normalizeProviderContinuationOptions,
  withProviderContinuationSource,
  type ProviderContinuation,
} from '../../../providerContinuation';
import {
  generateId,
  type AgentProviderContinuationContext,
} from '../../../aiChatStreamingSupport';
import { requestApproval as defaultRequestApproval } from '../../../shared/approvalGate';
import { previewToolResult } from '../../toolResultDedup';
import { MiddlewareChain } from '../../middleware/chain';
import { createPermissionMiddleware } from '../../middleware/permissionMiddleware';
import { createToolResultEvictionMiddleware } from '../../middleware/toolResultEvictionMiddleware';
import { PermissionEngine } from '../../policy/permissionEngine';
import type { MiddlewareBase } from '../../middleware/types';
import { buildCallOptions, mapV4Usage, type FlatUsage } from './modelAdapter';
import type { PolicyOpsToolsBundle } from './opsTools';
import { createToolRunner, type ToolRunner } from './toolExecutor';
import { createProgressGuard } from './progressGuard';

class ModelDeadline extends Error {
  constructor(readonly stage: 'first' | 'idle') { super('Model response timeout: ' + stage); }
}

/** One absolute first-output window, then an idle window per meaningful chunk. */
function modelDeadline(parent: AbortSignal, limits = { firstMs: 120_000, idleMs: 90_000 }) {
  const controller = new AbortController();
  const signal = AbortSignal.any([parent, controller.signal]);
  let stage: 'first' | 'idle' = 'first';
  let deadline = Date.now() + limits.firstMs;
  return {
    signal,
    progress() {
      stage = 'idle';
      deadline = Date.now() + limits.idleMs;
    },
    async wait<T>(pending: PromiseLike<T>): Promise<T> {
      if (Date.now() >= deadline && !signal.aborted) controller.abort(new ModelDeadline(stage));
      if (signal.aborted) {
        void Promise.resolve(pending).catch(() => {});
        throw signal.reason;
      }
      let timer: ReturnType<typeof setTimeout>;
      let cancel: () => void;
      const timeout = new Promise<never>((_, reject) => {
        cancel = () => reject(signal.reason);
        signal.addEventListener('abort', cancel, { once: true });
        timer = setTimeout(() => controller.abort(new ModelDeadline(stage)), Math.max(0, deadline - Date.now()));
      });
      try { return await Promise.race([pending, timeout]); }
      finally { clearTimeout(timer!); signal.removeEventListener('abort', cancel!); }
    },
  };
}

export interface PolicyOpsLoopInput {
  model: LanguageModelV4;
  modelTimeouts?: { firstMs: number; idleMs: number };
  /** System prompt, optionally pre-split into cache-breakpoint messages. */
  systemInstructions: string | SystemModelMessage[];
  toolsBundle: PolicyOpsToolsBundle;
  /** Prepared SDK messages: replayed history plus the current user message. */
  messages: ModelMessage[];
  signal: AbortSignal;
  maxSteps: number;
  modelId: string;
  providerId?: string;
  chatSessionId: string;
  turnId: string;
  assistantMsgId: string;
  permissionMode: AIPermissionMode;
  runtimeContext: AgentRuntimeContext;
  callOptions?: {
    maxOutputTokens?: number;
    temperature?: number;
    topP?: number;
    frequencyPenalty?: number;
    presencePenalty?: number;
    providerOptions?: ProviderOptions;
  };
  /** Prompt-cache message preparation applied before every model call. */
  prepareMessages?: (messages: ModelMessage[]) => ModelMessage[];
  prepareStep?: (args: {
    stepNumber: number;
    messages: ModelMessage[];
    runtimeContext: AgentRuntimeContext;
  }) => Promise<{ messages: ModelMessage[]; runtimeContext?: AgentRuntimeContext } | undefined>;
  continuationContext?: AgentProviderContinuationContext;
  /** Injectable for tests; defaults to the shared approval gate. */
  requestApproval?: typeof defaultRequestApproval;
  /** Middleware chain hooks; defaults to permission + tool-result eviction. */
  middleware?: MiddlewareBase[];
  /** Used by the default permission middleware; ignored when `middleware` is provided. */
  permissionEngine?: PermissionEngine;
  /**
   * Driver-provided runner — the wave scheduler replays approved plan steps
   * through the SAME instance (spec.md §3.1). Defaults to one built from the
   * middleware chain passed here.
   */
  runner?: ToolRunner;
  /** Resolves host/session targets from tool args for permission rule matching. */
  resolveTarget?: (args: Record<string, unknown>) => {
    sessionId?: string;
    hostId?: string;
    hostname?: string;
  };
  /** Set when this loop runs a subagent (spec.md §7); tags the audit records. */
  subagentId?: string;
  emit: TurnDriverContext['emit'];
  progressGuard?: ReturnType<typeof createProgressGuard>;
  ui: Pick<TurnUiCallbacks, 'addMessageToSession' | 'updateMessageById' | 'translate'>;
}

export interface PolicyOpsLoopResult {
  reason: 'completed' | 'aborted' | 'error';
  messages: ModelMessage[];
  usage?: FlatUsage;
  performance?: {
    responseTimeMs?: number;
    timeToFirstOutputMs?: number;
    outputTokensPerSecond?: number;
  };
  hadToolProgress: boolean;
  /**
   * The loop ran out of steps with the model still asking for tools.
   *
   * The model ends a turn by stopping to ask for tools; anything else that
   * ends the loop is the budget running out. A turn that ran out of budget
   * has not finished its work, and a caller that has to report the turn's
   * outcome needs to be able to tell the two apart.
   */
  stepLimitReached: boolean;
}

type AssistantPart =
  | { type: 'text'; text: string }
  | { type: 'reasoning'; text: string; providerOptions?: ProviderOptions }
  | {
      type: 'tool-call';
      toolCallId: string;
      toolName: string;
      input: unknown;
      providerExecuted?: boolean;
    };

interface PendingToolCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  malformed: boolean;
  providerExecuted?: boolean;
}

const scheduleFlush: (cb: () => void) => number =
  typeof requestAnimationFrame === 'function'
    ? cb => requestAnimationFrame(cb)
    : cb => setTimeout(cb, 16) as unknown as number;

const cancelScheduledFlush: (id: number) => void =
  typeof cancelAnimationFrame === 'function'
    ? id => cancelAnimationFrame(id)
    : id => clearTimeout(id);

function mergeProviderOptions(
  base: ProviderOptions | undefined,
  extra: ProviderOptions | undefined,
): ProviderOptions | undefined {
  if (!extra) return base;
  if (!base) return extra;
  const merged: ProviderOptions = { ...base };
  for (const [key, value] of Object.entries(extra)) {
    merged[key] = { ...merged[key], ...value };
  }
  return merged;
}

/** Only persist replayable reasoning ciphertext; a null payload must not overwrite a captured one. */
function hasReasoningEncryptedContent(options: Record<string, Record<string, unknown>>): boolean {
  return Object.values(options).some(providerOptions =>
    typeof providerOptions?.reasoningEncryptedContent === 'string'
    && providerOptions.reasoningEncryptedContent.length > 0,
  );
}

/**
 * The self-written ReAct loop over `model.doStream()` (docs/huntian/spec.md §10).
 * Replaces the SDK's streamText for the policy-ops backend: explicit per-step
 * model calls, tool-call/tool-result pairing maintained by the loop itself,
 * and injectable approval so Phase 3 can swap in the permission engine.
 */
export async function runPolicyOpsLoop(input: PolicyOpsLoopInput): Promise<PolicyOpsLoopResult> {
  const {
    model,
    toolsBundle,
    signal,
    maxSteps,
    modelId,
    providerId,
    chatSessionId,
    turnId,
    permissionMode,
    continuationContext,
    requestApproval = defaultRequestApproval,
    emit,
    ui,
  } = input;

  // The provider-layer tool declaration is rebuilt before every step: the
  // equipped set is mutable mid-turn (`reset_equipped_tools`, spec.md §6), so
  // a deactivated group's tools must vanish from the model's tool list
  // immediately rather than at the next turn.
  const buildStepDeclarations = (): LanguageModelV4FunctionTool[] =>
    toolsBundle.buildDeclarations();

  const chain = new MiddlewareChain(input.middleware ?? [
    createPermissionMiddleware({
      engine: input.permissionEngine ?? new PermissionEngine(),
      permissionMode,
      requestApproval,
    }),
    createToolResultEvictionMiddleware(),
  ]);
  // Tool execution lives in toolExecutor.ts so the wave scheduler replays
  // approved plan steps through the identical path (spec.md §3.1). The driver
  // passes its own runner when plan execution is wired; otherwise build one.
  const runner = input.runner ?? createToolRunner({
    chain,
    toolsBundle,
    signal,
    chatSessionId,
    turnId,
    permissionMode,
    ...(input.subagentId ? { subagentId: input.subagentId } : {}),
    ...(input.resolveTarget ? { resolveTarget: input.resolveTarget } : {}),
  });

  let messages = input.messages;
  let runtimeContext = input.runtimeContext;
  const startedAt = Date.now();
  let firstOutputAt: number | undefined;
  let hadToolProgress = false;
  let reason: PolicyOpsLoopResult['reason'] = 'completed';
  const progress = input.progressGuard ?? createProgressGuard(toolsBundle);
  // A middleware stop is deliberate, not exhaustion of the model step budget.
  let stoppedByMiddleware = false;
  let modelFinished = false;

  const totals = { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0 };
  let sawUsage = false;

  // --- UI sink state (streaming semantics) ---
  let activeMsgId = input.assistantMsgId;
  let lastAddedRole: 'assistant' | 'tool' = 'assistant';
  let pendingText = '';
  let flushHandle: number | null = null;

  const clearCompactionStatus = (messageId: string) => {
    ui.updateMessageById(chatSessionId, messageId, msg =>
      msg.role === 'assistant' && msg.statusText ? { ...msg, statusText: undefined } : msg,
    );
  };

  const ensureAssistantMessage = (): string => {
    if (lastAddedRole !== 'tool') return activeMsgId;
    clearCompactionStatus(activeMsgId);
    const newId = generateId();
    ui.addMessageToSession(chatSessionId, {
      id: newId,
      role: 'assistant',
      content: '',
      timestamp: Date.now(),
    });
    activeMsgId = newId;
    lastAddedRole = 'assistant';
    return activeMsgId;
  };

  const updateAssistantContinuation = (
    messageId: string,
    continuation: ProviderContinuation | undefined,
    thinkingText = '',
  ) => {
    if (!continuation && !thinkingText) return;
    const sourcedContinuation = withProviderContinuationSource(continuation, continuationContext?.source);
    ui.updateMessageById(chatSessionId, messageId, msg => {
      const providerContinuation = mergeProviderContinuation(msg.providerContinuation, sourcedContinuation);
      return {
        ...msg,
        ...(providerContinuation ? { providerContinuation } : {}),
        ...(thinkingText ? { thinking: (msg.thinking || '') + thinkingText } : {}),
      };
    });
  };

  const flushText = () => {
    if (pendingText) {
      const text = pendingText;
      pendingText = '';
      if (lastAddedRole === 'tool') {
        clearCompactionStatus(activeMsgId);
        const newId = generateId();
        ui.addMessageToSession(chatSessionId, {
          id: newId,
          role: 'assistant',
          content: text,
          timestamp: Date.now(),
        });
        activeMsgId = newId;
        lastAddedRole = 'assistant';
      } else {
        ui.updateMessageById(chatSessionId, activeMsgId, msg => ({
          ...msg,
          content: msg.content + text,
          ...(msg.statusText ? { statusText: undefined } : {}),
        }));
      }
    }
    flushHandle = null;
  };

  const scheduleTextFlush = () => {
    if (flushHandle === null) flushHandle = scheduleFlush(flushText);
  };

  const cancelPendingFlush = () => {
    if (flushHandle !== null) {
      cancelScheduledFlush(flushHandle);
      flushHandle = null;
    }
  };

  const appendToolResultToUi = (toolCallId: string, content: string, isError: boolean) => {
    cancelPendingFlush();
    flushText();
    ui.updateMessageById(chatSessionId, activeMsgId, msg =>
      msg.role === 'assistant' && msg.executionStatus === 'running'
        ? { ...msg, executionStatus: 'completed', statusText: undefined }
        : msg,
    );
    ui.addMessageToSession(chatSessionId, {
      id: generateId(),
      role: 'tool',
      content: '',
      toolResults: [{ toolCallId, content, isError }],
      timestamp: Date.now(),
      executionStatus: 'completed',
    });
    lastAddedRole = 'tool';
  };

  try {
    for (let stepNumber = 1; stepNumber <= maxSteps; stepNumber += 1) {
      if (signal.aborted) {
        reason = 'aborted';
        break;
      }

      const prepared = await input.prepareStep?.({ stepNumber, messages, runtimeContext });
      if (prepared?.runtimeContext) runtimeContext = prepared.runtimeContext;
      let stepMessages = prepared?.messages ?? messages;
      // Never replace the step prompt with [] (#4102).
      if (stepMessages.length === 0 && messages.length > 0) stepMessages = messages;
      if (stepMessages.length === 0) {
        throw new Error('Invalid prompt: huntian-AI refused an empty messages array (#4102).');
      }
      const reasoning = await chain.runOnReasoning({
        stepNumber,
        messages: stepMessages,
        modelId,
        providerId,
        chatSessionId,
        turnId,
        abortSignal: signal,
      });
      if ('veto' in reasoning) {
        stoppedByMiddleware = true;
        // A middleware veto ends the turn without a model call; the synthetic
        // assistant text keeps the transcript coherent.
        const vetoText = reasoning.veto.text;
        if (vetoText) {
          const messageId = ensureAssistantMessage();
          ui.updateMessageById(chatSessionId, messageId, msg => ({
            ...msg,
            content: msg.content + vetoText,
          }));
          emit({
            id: `model-delta-veto-${turnId}-${stepNumber}`,
            type: 'model_delta',
            text: vetoText,
          } as AgentEvent);
          messages = [...stepMessages, { role: 'assistant', content: [{ type: 'text', text: vetoText }] }];
        } else {
          messages = stepMessages;
        }
        break;
      }
      messages = reasoning.messages;
      stepMessages = reasoning.messages;
      const callMessages = input.prepareMessages ? input.prepareMessages(reasoning.messages) : reasoning.messages;

      const callId = generateId();
      emit({
        id: `model-call-start-${callId}`,
        type: 'model_call_start',
        callId,
        modelId,
        providerId,
      } as AgentEvent);

      const modelStartedAt = Date.now();
      const clock = modelDeadline(signal, input.modelTimeouts);
      const pendingIds = new Set<string>();
      const reportTimeout = (err: ModelDeadline) => {
        const first = err.stage === 'first';
        const message = ui.translate?.(first ? 'ai.plan.modelFirstTimeout' : 'ai.plan.modelIdleTimeout')
          ?? (first ? 'Model first output timed out.' : 'Model stream stalled.');
        emit({ id: 'timeout-' + callId, type: 'error', message, code: first ? 'MODEL_FIRST_TIMEOUT' : 'MODEL_IDLE_TIMEOUT', recoverable: false } as AgentEvent);
        ui.updateMessageById(chatSessionId, activeMsgId, msg => ({ ...msg, statusText: '', executionStatus: 'failed',
          toolCalls: msg.toolCalls?.filter(call => !pendingIds.has(call.id)) }));
        ui.addMessageToSession(chatSessionId, { id: generateId(), role: 'assistant', content: '', timestamp: Date.now(),
          errorInfo: { type: 'timeout', message, retryable: !hadToolProgress } });
        reason = 'error';
      };
      let reader: ReadableStreamDefaultReader<LanguageModelV4StreamPart>;
      try {
        const { stream } = await clock.wait(model.doStream(buildCallOptions({
          systemInstructions: input.systemInstructions,
          messages: callMessages,
          tools: buildStepDeclarations(),
          abortSignal: clock.signal,
          ...input.callOptions,
        })));
        reader = stream.getReader();
      } catch (err) {
        if (signal.aborted) { reason = 'aborted'; break; }
        if (!(clock.signal.reason instanceof ModelDeadline)) throw err;
        reportTimeout(clock.signal.reason);
        break;
      }

      const assistantParts: AssistantPart[] = [];
      const textPartById = new Map<string, AssistantPart & { type: 'text' }>();
      const reasoningPartById = new Map<string, AssistantPart & { type: 'reasoning' }>();
      const pendingCalls: PendingToolCall[] = [];
      const providerToolResults: Array<{ toolCallId: string; toolName: string; output: LanguageModelV4ToolResultOutput }> = [];
      let usage: LanguageModelV4Usage | undefined;
      let finishReasonText: string | undefined;
      let stepModelId = modelId;
      let streamErrored = false;
      let deltaCounter = 0;

      const getOrCreateTextPart = (id: string) => {
        let part = textPartById.get(id);
        if (!part) {
          part = { type: 'text', text: '' };
          textPartById.set(id, part);
          assistantParts.push(part);
        }
        return part;
      };

      const getOrCreateReasoningPart = (id: string) => {
        let part = reasoningPartById.get(id);
        if (!part) {
          part = { type: 'reasoning', text: '' };
          reasoningPartById.set(id, part);
          assistantParts.push(part);
        }
        return part;
      };

      try {
        while (true) {
          const { done, value } = await clock.wait(reader.read());
          if (done) break;
          const part = value as LanguageModelV4StreamPart;
          if (part.type === 'tool-call' || part.type === 'tool-result'
            || ((part.type === 'text-delta' || part.type === 'reasoning-delta' || part.type === 'tool-input-delta') && part.delta)) clock.progress();
          switch (part.type) {
            case 'text-delta': {
              firstOutputAt ??= Date.now();
              deltaCounter += 1;
              emit({
                id: `model-delta-${callId}-${deltaCounter}`,
                type: 'model_delta',
                text: part.delta,
              } as AgentEvent);
              getOrCreateTextPart(part.id).text += part.delta;
              pendingText += part.delta;
              scheduleTextFlush();
              const providerOptions = normalizeProviderContinuationOptions(part.providerMetadata);
              if (providerOptions) {
                updateAssistantContinuation(ensureAssistantMessage(), { textProviderOptions: providerOptions });
              }
              break;
            }
            case 'reasoning-start': {
              getOrCreateReasoningPart(part.id);
              break;
            }
            case 'reasoning-delta': {
              firstOutputAt ??= Date.now();
              cancelPendingFlush();
              flushText();
              deltaCounter += 1;
              emit({
                id: `reasoning-delta-${callId}-${deltaCounter}`,
                type: 'reasoning_delta',
                text: part.delta,
              } as AgentEvent);
              const reasoningPart = getOrCreateReasoningPart(part.id);
              reasoningPart.text += part.delta;
              const providerOptions = normalizeProviderContinuationOptions(part.providerMetadata);
              if (providerOptions) {
                reasoningPart.providerOptions = mergeProviderOptions(reasoningPart.providerOptions, providerOptions);
              }
              if (part.delta || providerOptions) {
                updateAssistantContinuation(ensureAssistantMessage(), {
                  reasoningParts: [{
                    text: part.delta,
                    ...(providerOptions ? { providerOptions } : {}),
                  }],
                }, part.delta);
              }
              break;
            }
            case 'reasoning-end': {
              const providerOptions = normalizeProviderContinuationOptions(part.providerMetadata);
              if (providerOptions) {
                const reasoningPart = getOrCreateReasoningPart(part.id);
                reasoningPart.providerOptions = mergeProviderOptions(reasoningPart.providerOptions, providerOptions);
                // Encrypted reasoning content arrives on reasoning-end for Responses
                // `store: false`; persist it or stateless replay silently drops the item.
                if (hasReasoningEncryptedContent(providerOptions)) {
                  cancelPendingFlush();
                  flushText();
                  updateAssistantContinuation(ensureAssistantMessage(), {
                    reasoningParts: [{ text: '', providerOptions }],
                  });
                }
              }
              break;
            }
            case 'tool-call': {
              cancelPendingFlush();
              flushText();
              hadToolProgress = true;
              let args: Record<string, unknown> = {};
              let malformed = false;
              try {
                const parsed: unknown = JSON.parse(part.input);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                  args = parsed as Record<string, unknown>;
                } else {
                  malformed = true;
                }
              } catch {
                malformed = true;
              }
              if (pendingCalls.some(call => call.toolCallId === part.toolCallId)) break;
              if (!part.providerExecuted) pendingIds.add(part.toolCallId);
              pendingCalls.push({
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                args,
                malformed,
                providerExecuted: part.providerExecuted,
              });
              assistantParts.push({
                type: 'tool-call',
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                input: malformed ? part.input : args,
                ...(part.providerExecuted ? { providerExecuted: true } : {}),
              });
              emit({
                id: `tool-call-${part.toolCallId}`,
                type: 'tool_call',
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                args,
              } as AgentEvent);
              const providerOptions = normalizeProviderContinuationOptions(part.providerMetadata);
              const messageId = ensureAssistantMessage();
              ui.updateMessageById(chatSessionId, messageId, msg => ({
                ...msg,
                toolCalls: [...(msg.toolCalls || []), {
                  id: part.toolCallId,
                  name: part.toolName,
                  arguments: args,
                }],
                executionStatus: 'running',
                statusText: undefined,
              }));
              if (providerOptions) {
                updateAssistantContinuation(messageId, {
                  toolCallProviderOptionsById: { [part.toolCallId]: providerOptions },
                });
              }
              break;
            }
            case 'tool-result': {
              // Provider-executed tools stream their own results.
              const isError = part.isError === true;
              if (providerToolResults.some(result => result.toolCallId === part.toolCallId)) break;
              providerToolResults.push({
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                output: isError
                  ? { type: 'error-json', value: part.result }
                  : { type: 'json', value: part.result },
              });
              const preview = previewToolResult(part.result);
              // Persist what the model saw, not the shorter preview: history
              // replay must reproduce the exact wire content so the next turn
              // keeps the prompt-cache prefix (same rule the SDK stream had).
              appendToolResultToUi(
                part.toolCallId,
                typeof part.result === 'string' ? part.result : JSON.stringify(part.result),
                isError,
              );
              emit({
                id: `tool-result-${part.toolCallId}`,
                type: 'tool_result',
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                result: preview,
                isError,
              } as AgentEvent);
              break;
            }
            case 'raw': {
              const continuation = extractProviderContinuationFromRawChunk(part.rawValue);
              if (continuation) {
                cancelPendingFlush();
                flushText();
                const reasoningContent = continuation.openAIChatAssistantFields?.reasoning_content;
                updateAssistantContinuation(
                  ensureAssistantMessage(),
                  continuation,
                  typeof reasoningContent === 'string' ? reasoningContent : '',
                );
              }
              break;
            }
            case 'response-metadata': {
              if (part.modelId) stepModelId = part.modelId;
              break;
            }
            case 'finish': {
              usage = part.usage;
              finishReasonText = part.finishReason.unified;
              break;
            }
            case 'tool-approval-request': {
              // Provider-executed approvals are not part of the policy-ops surface.
              console.warn('[huntian-AI] Unexpected tool-approval-request stream part ignored.');
              break;
            }
            case 'error': {
              cancelPendingFlush();
              flushText();
              const err = part.error;
              if (isRequestTooLargeError(err)) {
                throw createAgentRequestTooLargeRetryError(err, hadToolProgress);
              }
              if (isInvalidAnthropicThinkingSignatureError(err)) {
                throw createAgentAnthropicSignatureRetryError(err, hadToolProgress);
              }
              const classified = classifyError(err);
              emit({
                id: `stream-error-${callId}-${Date.now()}`,
                type: 'error',
                message: classified.message,
                recoverable: false,
              } as AgentEvent);
              ui.updateMessageById(chatSessionId, activeMsgId, msg => ({
                ...msg,
                statusText: '',
                executionStatus: msg.executionStatus === 'running' ? 'failed' : msg.executionStatus,
              }));
              ui.addMessageToSession(chatSessionId, {
                id: generateId(),
                role: 'assistant',
                content: '',
                errorInfo: classified,
                timestamp: Date.now(),
              });
              streamErrored = true;
              void reader.cancel().catch(() => {});
              break;
            }
            default:
              // text-start/text-end/tool-input-*/stream-start/file/source/custom:
              // complete tool-call parts make input deltas redundant.
              break;
          }
          if (streamErrored) break;
        }
      } catch (readErr) {
        if (signal.aborted || clock.signal.reason instanceof ModelDeadline) void reader.cancel().catch(() => {});
        if (!signal.aborted && clock.signal.reason instanceof ModelDeadline) {
          cancelPendingFlush();
          flushText();
          reportTimeout(clock.signal.reason);
          break;
        }
        if (signal.aborted && !isRequestTooLargeError(readErr)) {
          reason = 'aborted';
          cancelPendingFlush();
          flushText();
          reader.releaseLock();
          break;
        }
        cancelPendingFlush();
        flushText();
        reader.releaseLock();
        if (isRequestTooLargeError(readErr)) {
          throw createAgentRequestTooLargeRetryError(readErr, hadToolProgress);
        }
        if (isInvalidAnthropicThinkingSignatureError(readErr)) {
          throw createAgentAnthropicSignatureRetryError(readErr, hadToolProgress);
        }
        throw readErr;
      } finally {
        try {
          reader.releaseLock();
        } catch {
          // Already released on the abort/error paths.
        }
      }
      cancelPendingFlush();
      flushText();

      if (streamErrored || signal.aborted) {
        reason = signal.aborted ? 'aborted' : 'error';
        break;
      }

      if (usage) {
        sawUsage = true;
        const mapped = mapV4Usage(usage);
        totals.promptTokens += mapped.promptTokens;
        totals.cachedPromptTokens += mapped.cachedPromptTokens ?? 0;
        totals.completionTokens += mapped.completionTokens;
        totals.reasoningTokens += mapped.reasoningTokens ?? 0;
      }
      const stepUsage = usage ? mapV4Usage(usage) : undefined;
      emit({
        id: `step-end-${callId}-${stepNumber}`,
        type: 'step_end',
        modelMs: Math.max(0, Date.now() - modelStartedAt),
        callId,
        stepNumber,
        modelId: stepModelId,
        finishReason: finishReasonText,
        promptTokens: stepUsage?.promptTokens ?? 0,
        cachedPromptTokens: stepUsage?.cachedPromptTokens,
        completionTokens: stepUsage?.completionTokens ?? 0,
        totalTokens: stepUsage?.totalTokens ?? 0,
      } as AgentEvent);

      if (assistantParts.length > 0) {
        const assistantMessage: ModelMessage = {
          role: 'assistant',
          content: assistantParts.map(part => (part.type === 'reasoning'
            ? {
              type: 'reasoning' as const,
              text: part.text,
              ...(part.providerOptions ? { providerOptions: part.providerOptions } : {}),
            }
            : part.type === 'text'
              ? { type: 'text' as const, text: part.text }
              : {
                type: 'tool-call' as const,
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                input: part.input,
                ...(part.providerExecuted ? { providerExecuted: true } : {}),
              })),
        };
        const after = await chain.runOnReasoningAfter({
          stepNumber,
          messages: [...messages, assistantMessage],
          assistantMessage,
          ...(stepUsage ? { usage: stepUsage } : {}),
          ...(finishReasonText ? { finishReason: finishReasonText } : {}),
          chatSessionId,
          turnId,
        });
        messages = [...messages, after?.assistantMessage ?? assistantMessage];
      }

      if (pendingCalls.length === 0 && providerToolResults.length === 0) {
        modelFinished = true;
        break;
      }

      const toolResultParts: Array<{
        type: 'tool-result';
        toolCallId: string;
        toolName: string;
        output: LanguageModelV4ToolResultOutput;
      }> = [];
      for (const providerResult of providerToolResults) {
        toolResultParts.push({
          type: 'tool-result',
          toolCallId: providerResult.toolCallId,
          toolName: providerResult.toolName,
          output: providerResult.output,
        });
      }
      let stalled = false;
      const paired = new Set(providerToolResults.map(result => result.toolCallId));
      // Sequential on purpose: same-host SSH writes must stay ordered.
      for (const call of pendingCalls) {
        if (paired.has(call.toolCallId)) continue;
        paired.add(call.toolCallId);
        const missing = 'Provider execution result missing. The tool was not replayed locally.';
        const skipped = 'Not executed: this turn stopped because tool calls made no progress.';
        if (!call.providerExecuted && progress.blocks(call)) stalled = true;
        const outcome = call.providerExecuted
          ? { output: { type: 'error-text' as const, value: missing }, isError: true, preview: missing, executionMs: undefined }
          : stalled
            ? { output: { type: 'execution-denied' as const, reason: skipped }, isError: true, preview: skipped, executionMs: undefined }
            : await runner.runToolCall(call, stepMessages, stepNumber);
        if (!stalled && !call.providerExecuted) stalled = progress.observe(call, outcome);
        const { output, isError, preview, executionMs } = outcome;
        toolResultParts.push({
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output,
        });
        if (output.type === 'execution-denied') {
          appendToolResultToUi(call.toolCallId, output.reason ?? 'Tool execution denied.', true);
        } else {
          // Persist the exact model-facing serialization (text → the string,
          // json → JSON.stringify) so cross-turn history replay reproduces
          // this request's prefix byte-for-byte.
          appendToolResultToUi(
            call.toolCallId,
            typeof output.value === 'string' ? output.value : JSON.stringify(output.value),
            isError,
          );
        }
        emit({
          id: `tool-result-${call.toolCallId}`,
          type: 'tool_result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          result: preview,
          isError,
          ...(executionMs != null ? { executionMs } : {}),
        } as AgentEvent);
      }
      // Pairing invariant: every tool-call part gets a tool-result in the
      // dedicated role:'tool' message before the next model call.
      messages = [...messages, { role: 'tool', content: toolResultParts }];

      if (signal.aborted) {
        reason = 'aborted';
        break;
      }
      if (stalled) {
        reason = 'error';
        const text = ui.translate?.('ai.phase.noProgress')
          ?? 'Stopped: repeated tool calls made no progress. Check the last result and target before trying again.';
        ui.updateMessageById(chatSessionId, ensureAssistantMessage(), msg => ({ ...msg, content: text, executionStatus: 'failed' }));
        messages = [...messages, { role: 'assistant', content: [{ type: 'text', text }] }];
        emit({ id: `no-progress-${turnId}-${stepNumber}`, type: 'error', code: 'NO_PROGRESS', message: text, recoverable: false } as AgentEvent);
        break;
      }
    }
  } finally {
    cancelPendingFlush();
    flushText();
  }

  const totalUsage: FlatUsage | undefined = sawUsage
    ? {
      promptTokens: totals.promptTokens,
      ...(totals.cachedPromptTokens > 0 ? { cachedPromptTokens: totals.cachedPromptTokens } : {}),
      completionTokens: totals.completionTokens,
      ...(totals.reasoningTokens > 0 ? { reasoningTokens: totals.reasoningTokens } : {}),
      totalTokens: totals.promptTokens + totals.completionTokens,
    }
    : undefined;

  if (totalUsage) {
    emit({
      id: `usage-${turnId}`,
      type: 'usage',
      promptTokens: totalUsage.promptTokens,
      cachedPromptTokens: totalUsage.cachedPromptTokens,
      completionTokens: totalUsage.completionTokens,
      reasoningTokens: totalUsage.reasoningTokens,
      totalTokens: totalUsage.totalTokens,
      estimated: false,
    } as AgentEvent);
    ui.updateMessageById(chatSessionId, activeMsgId, msg => ({
      ...msg,
      usage: {
        inputTokens: totalUsage.promptTokens,
        cachedInputTokens: totalUsage.cachedPromptTokens,
        outputTokens: totalUsage.completionTokens,
        reasoningTokens: totalUsage.reasoningTokens,
        totalTokens: totalUsage.totalTokens,
        estimated: false,
      },
    }));
  }

  const responseTimeMs = Date.now() - startedAt;
  const performance = {
    responseTimeMs,
    ...(firstOutputAt != null ? { timeToFirstOutputMs: firstOutputAt - startedAt } : {}),
    ...(totalUsage && totalUsage.completionTokens > 0 && responseTimeMs > 0
      ? { outputTokensPerSecond: totalUsage.completionTokens / (responseTimeMs / 1000) }
      : {}),
  };
  emit({
    id: `performance-${turnId}`,
    type: 'performance',
    responseTimeMs: performance.responseTimeMs,
    timeToFirstOutputMs: performance.timeToFirstOutputMs,
    outputTokensPerSecond: performance.outputTokensPerSecond,
  } as AgentEvent);

  return {
    reason,
    messages,
    usage: totalUsage,
    performance,
    hadToolProgress,
    stepLimitReached: reason === 'completed' && !modelFinished && !stoppedByMiddleware,
  };
}

export type { ChatMessage };
