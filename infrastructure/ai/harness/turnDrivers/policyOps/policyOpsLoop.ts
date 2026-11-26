import type { ModelMessage, SystemModelMessage } from 'ai';
import type {
  LanguageModelV4,
  LanguageModelV4StreamPart,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
} from '@ai-sdk/provider';
import { asSchema } from '@ai-sdk/provider-utils';
import type { FlexibleSchema, ProviderOptions, ValidationResult } from '@ai-sdk/provider-utils';
import type { JSONValue } from '@ai-sdk/provider';

import type { AgentEvent } from '../../types';
import type { AIPermissionMode, ChatMessage } from '../../../types';
import type { CattyRuntimeContext, CattyToolContext } from '../../cattyRuntimeContext';
import type { TurnDriverContext, TurnUiCallbacks } from '../types';
import { classifyError, isInvalidAnthropicThinkingSignatureError, isRequestTooLargeError } from '../../../errorClassifier';
import {
  createCattyAnthropicSignatureRetryError,
  createCattyRequestTooLargeRetryError,
} from '../../../cattyRequestTooLargeRetry';
import {
  extractProviderContinuationFromRawChunk,
  mergeProviderContinuation,
  normalizeProviderContinuationOptions,
  withProviderContinuationSource,
  type ProviderContinuation,
} from '../../../providerContinuation';
import {
  formatToolErrorContent,
  generateId,
  isToolResultError,
  type CattyProviderContinuationContext,
} from '../../../aiChatStreamingSupport';
import { requestApproval as defaultRequestApproval } from '../../../shared/approvalGate';
import { resolveCapabilityId } from '../../permissionGrants';
import { previewToolResult } from '../../toolResultDedup';
import { MiddlewareChain } from '../../middleware/chain';
import { createPermissionMiddleware } from '../../middleware/permissionMiddleware';
import { createToolResultEvictionMiddleware } from '../../middleware/toolResultEvictionMiddleware';
import { PermissionEngine } from '../../policy/permissionEngine';
import type { ActingContext, ActingOutcome, MiddlewareBase } from '../../middleware/types';
import { buildCallOptions, mapV4Usage, type FlatUsage } from './modelAdapter';
import type { PolicyOpsToolsBundle } from './opsTools';

export interface PolicyOpsLoopInput {
  model: LanguageModelV4;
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
  runtimeContext: CattyRuntimeContext;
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
    runtimeContext: CattyRuntimeContext;
  }) => Promise<{ messages: ModelMessage[]; runtimeContext?: CattyRuntimeContext } | undefined>;
  continuationContext?: CattyProviderContinuationContext;
  /** Injectable for tests; defaults to the shared approval gate. */
  requestApproval?: typeof defaultRequestApproval;
  /** Middleware chain hooks; defaults to permission + tool-result eviction. */
  middleware?: MiddlewareBase[];
  /** Used by the default permission middleware; ignored when `middleware` is provided. */
  permissionEngine?: PermissionEngine;
  /** Resolves host/session targets from tool args for permission rule matching. */
  resolveTarget?: (args: Record<string, unknown>) => {
    sessionId?: string;
    hostId?: string;
    hostname?: string;
  };
  emit: TurnDriverContext['emit'];
  ui: Pick<TurnUiCallbacks, 'addMessageToSession' | 'updateMessageById'>;
}

export interface PolicyOpsLoopResult {
  reason: 'completed' | 'aborted';
  messages: ModelMessage[];
  usage?: FlatUsage;
  performance?: {
    responseTimeMs?: number;
    timeToFirstOutputMs?: number;
    outputTokensPerSecond?: number;
  };
  hadToolProgress: boolean;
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

function isAsyncIterable(value: unknown): value is AsyncIterable<unknown> {
  return typeof value === 'object' && value !== null && Symbol.asyncIterator in value;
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

  const { tools, toolsContext, specByToolName, declarations } = toolsBundle;

  const resolveTarget = input.resolveTarget
    ?? ((args: Record<string, unknown>) => ({
      sessionId: typeof args.sessionId === 'string' ? args.sessionId : undefined,
    }));
  const chain = new MiddlewareChain(input.middleware ?? [
    createPermissionMiddleware({
      engine: input.permissionEngine ?? new PermissionEngine(),
      permissionMode,
      requestApproval,
    }),
    createToolResultEvictionMiddleware(),
  ]);

  let messages = input.messages;
  let runtimeContext = input.runtimeContext;
  const startedAt = Date.now();
  let firstOutputAt: number | undefined;
  let hadToolProgress = false;
  let reason: PolicyOpsLoopResult['reason'] = 'completed';

  const totals = { promptTokens: 0, cachedPromptTokens: 0, completionTokens: 0, reasoningTokens: 0 };
  let sawUsage = false;

  // --- UI sink state (mirrors the streaming semantics of the catty processor) ---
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

  // --- tool execution: the middleware chain gates (Phase 3 permission engine),
  // --- the executor below only validates and runs the tool.
  const lookupToolEntry = (toolName: string) => tools[toolName] as
    | { inputSchema?: unknown; execute?: (input: never, options: never) => unknown }
    | undefined;

  const executeToolCall = async (
    call: PendingToolCall,
    stepMessages: ModelMessage[],
  ): Promise<ActingOutcome> => {
    const toolEntry = lookupToolEntry(call.toolName);
    if (!toolEntry?.execute) {
      const preview = `Unknown tool "${call.toolName}". List the available tools and choose one of them.`;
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

    try {
      let result = await (toolEntry.execute as (
        args: Record<string, unknown>,
        options: { toolCallId: string; messages: ModelMessage[]; abortSignal?: AbortSignal; context: CattyToolContext },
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
      return { output, isError, preview: previewToolResult(result) };
    } catch (err) {
      if (signal.aborted) {
        const preview = 'Tool call cancelled.';
        return { output: { type: 'error-text', value: preview }, isError: true, preview };
      }
      const preview = formatToolErrorContent(err);
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }
  };

  const runToolCall = async (
    call: PendingToolCall,
    stepMessages: ModelMessage[],
    stepNumber: number,
  ): Promise<ActingOutcome> => {
    // Malformed calls never reach the permission gate — nothing would execute.
    if (call.malformed) {
      const preview = 'Tool call arguments were not valid JSON and the tool was not executed.';
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }
    if (!lookupToolEntry(call.toolName)?.execute) {
      const preview = `Unknown tool "${call.toolName}". List the available tools and choose one of them.`;
      return { output: { type: 'error-text', value: preview }, isError: true, preview };
    }
    const spec = specByToolName.get(call.toolName);
    const actingContext: ActingContext = {
      call: {
        toolCallId: call.toolCallId,
        toolName: call.toolName,
        args: call.args,
        capabilityId: spec?.capabilityId ?? resolveCapabilityId(call.toolName),
        policy: spec?.policy,
        target: resolveTarget(call.args),
      },
      stepNumber,
      stepMessages,
      chatSessionId,
      turnId,
      abortSignal: signal,
      permissionMode,
    };
    return chain.runOnActing(actingContext, () => executeToolCall(call, stepMessages));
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

      const { stream } = await model.doStream(buildCallOptions({
        systemInstructions: input.systemInstructions,
        messages: callMessages,
        tools: declarations,
        abortSignal: signal,
        ...input.callOptions,
      }));
      const reader = stream.getReader();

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
          const { done, value } = await reader.read();
          if (done) break;
          const part = value as LanguageModelV4StreamPart;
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
              providerToolResults.push({
                toolCallId: part.toolCallId,
                toolName: part.toolName,
                output: isError
                  ? { type: 'error-json', value: part.result }
                  : { type: 'json', value: part.result },
              });
              const preview = previewToolResult(part.result);
              appendToolResultToUi(part.toolCallId, preview, isError);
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
                throw createCattyRequestTooLargeRetryError(err, hadToolProgress);
              }
              if (isInvalidAnthropicThinkingSignatureError(err)) {
                throw createCattyAnthropicSignatureRetryError(err, hadToolProgress);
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
              break;
            }
            default:
              // text-start/text-end/tool-input-*/stream-start/file/source/custom:
              // complete tool-call parts make input deltas redundant.
              break;
          }
        }
      } catch (readErr) {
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
          throw createCattyRequestTooLargeRetryError(readErr, hadToolProgress);
        }
        if (isInvalidAnthropicThinkingSignatureError(readErr)) {
          throw createCattyAnthropicSignatureRetryError(readErr, hadToolProgress);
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
        if (signal.aborted) reason = 'aborted';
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
      // Sequential on purpose: same-host SSH writes must stay ordered.
      for (const call of pendingCalls) {
        const { output, isError, preview } = await runToolCall(call, stepMessages, stepNumber);
        toolResultParts.push({
          type: 'tool-result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          output,
        });
        if (output.type === 'execution-denied') {
          appendToolResultToUi(call.toolCallId, output.reason ?? 'Tool execution denied.', true);
        } else {
          appendToolResultToUi(call.toolCallId, preview, isError);
        }
        emit({
          id: `tool-result-${call.toolCallId}`,
          type: 'tool_result',
          toolCallId: call.toolCallId,
          toolName: call.toolName,
          result: preview,
          isError,
        } as AgentEvent);
      }
      // Pairing invariant: every tool-call part gets a tool-result in the
      // dedicated role:'tool' message before the next model call.
      messages = [...messages, { role: 'tool', content: toolResultParts }];

      if (signal.aborted) {
        reason = 'aborted';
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

  return { reason, messages, usage: totalUsage, performance, hadToolProgress };
}

export type { ChatMessage };
