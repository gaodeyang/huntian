import type { ModelMessage } from 'ai';
import type { OpenAIChatAssistantFields } from '../../../providerContinuation';
import {
  DEFAULT_CONTEXT_WINDOW_TOKENS,
  DEFAULT_PROTECT_RECENT_MESSAGES,
  estimateUnknownTokens,
  findSafeChatMessageCompactionSplitIndex,
  resolveContextWindow,
} from '../../../contextCompaction';
import {
  isWebSearchReady,
  normalizeResponseIdleTimeoutSeconds,
  resolveOpenAIApi,
  resolveProviderStyle,
} from '../../../types';
import {
  applyResponsesApiStatelessStoreOption,
  buildCattyReasoningProviderOptions,
  estimateReasoningOutputReserve,
  resolveEffectiveCattyReasoningEffort,
} from '../../../cattyReasoning';
import { createModelFromConfig, resolveProviderEndpoint } from '../../../sdk/providers';
import type { ExecutorContext } from '../../../cattyAgent/executor';
import type { SharedV4ProviderOptions } from '@ai-sdk/provider';
import { createInitialCattyRuntimeContext } from '../../cattyRuntimeContext';
import { prepareStepContext, extractLatestUserGoal } from '../../contextManager';
import {
  compactCattyMessages,
  prepareCattyMessagesForStream,
} from '../../cattyRuntime';
import { computeTotalInputTokens, DEFAULT_MAX_OUTPUT_TOKENS } from '../../contextBudget';
import { clearChatSessionCancelled } from '../../agentStop';
import { isInvalidAnthropicThinkingSignatureError, isRequestTooLargeError } from '../../../errorClassifier';
import { hadToolProgressBeforeRequestTooLarge } from '../../../cattyRequestTooLargeRetry';
import {
  providerAllowsAnthropicSignedThinkingRemoval,
  stripAnthropicSignedReasoningParts,
} from '../../anthropicThinkingBinding';
import { getHuntianBridge, generateId, resolveUserSkillsContext } from '../../../aiChatStreamingSupport';
import {
  buildCattySdkMessages,
  collectOpenAIChatAssistantFieldsForMessages,
  collectPreservedTerminalWriteFingerprints,
  createContinuationContext,
} from '../cattyMessageBuilder';
import { fitLargeUserInputForModel } from '../../largeUserInput';
import { buildPromptContextSnapshot } from '../../promptContextSnapshot';
import {
  initializeModelPrivacy,
  protectModel,
  redactOpenAIChatAssistantFields,
  type ModelPrivacyBridge,
} from '../../modelPrivacy';
import { createCattyPromptCache } from '../../cattyPromptCache';
import { getBackendDescriptor } from '../../backendRegistry';
import { MiddlewareChain } from '../../middleware/chain';
import { createPermissionMiddleware } from '../../middleware/permissionMiddleware';
import { createToolResultEvictionMiddleware } from '../../middleware/toolResultEvictionMiddleware';
import { PermissionEngine } from '../../policy/permissionEngine';
import type { MiddlewareBase } from '../../middleware/types';
import { buildHuntianSystemPrompt } from './promptBuilder';
import { createPolicyOpsToolsBundle } from './opsTools';
import { runPolicyOpsLoop } from './policyOpsLoop';
import type { AgentEvent } from '../../types';
import type { PolicyOpsTurnInput, TurnDriver, TurnDriverContext } from '../types';

const descriptor = getBackendDescriptor('policy-ops');

export class PolicyOpsTurnDriver implements TurnDriver {
  readonly backend = 'policy-ops' as const;

  async run(input: import('../types').TurnInput, ctx: TurnDriverContext): Promise<void> {
    if (input.backend !== 'policy-ops') {
      throw new Error('PolicyOpsTurnDriver received non-policy-ops input');
    }
    await runPolicyOpsTurn(input, ctx);
  }

  abort(): void {
    // Abort is handled via AbortSignal on the turn input.
  }
}

async function runPolicyOpsTurn(input: PolicyOpsTurnInput, ctx: TurnDriverContext): Promise<void> {
  const {
    chatSessionId: sessionId,
    userText: trimmed,
    signal,
    currentSession,
    assistantMsgId,
    context,
    attachments,
    maxIterations,
    bridge,
    ui,
  } = input;

  const huntianBridge = (bridge ?? getHuntianBridge()) as NonNullable<ReturnType<typeof getHuntianBridge>>;
  const privacy = await initializeModelPrivacy(huntianBridge as ModelPrivacyBridge, sessionId);
  const toolOutputTempBridge = huntianBridge as typeof huntianBridge & {
    getToolOutputPersistenceStatus?: () => Promise<{ durable: boolean; reason?: string }>;
    writeToolOutputTemp?: (
      record: import('../../toolOutputStore').PersistedToolOutputRecord,
      content: string,
    ) => Promise<{ ok: boolean; path?: string; error?: string }>;
    restoreToolOutputTemp?: (
      handleId: string,
      chatSessionId: string,
    ) => Promise<{ path: string; record: import('../../toolOutputStore').PersistedToolOutputRecord } | null>;
    readToolOutputTemp?: (
      path: string,
      request: import('../../toolOutputStore').ReadToolOutputInput,
    ) => Promise<Omit<import('../../toolOutputStore').ToolOutputReadResult, 'handleId' | 'storedChars' | 'sourceTruncated'> | null>;
    deleteToolOutputTemp?: (path: string) => Promise<{ ok: boolean }>;
    deleteChatToolOutputsTemp?: (chatSessionId: string) => Promise<{ deletedCount: number }>;
    deleteTerminalToolOutputsTemp?: (
      chatSessionId: string,
      terminalSessionId: string,
    ) => Promise<{ deletedCount: number }>;
    deleteTerminalToolOutputsEverywhereTemp?: (terminalSessionId: string) => Promise<{ deletedCount: number }>;
  };
  const persistenceStatus = await toolOutputTempBridge.getToolOutputPersistenceStatus?.()
    .catch((): { durable: boolean; reason?: string } => ({ durable: false }));
  if (
    toolOutputTempBridge.writeToolOutputTemp
    && toolOutputTempBridge.readToolOutputTemp
    && toolOutputTempBridge.deleteToolOutputTemp
  ) {
    ctx.toolOutputStore.setPersistence?.({
      write: async (record, content) => {
        if (!persistenceStatus?.durable) {
          throw new Error(persistenceStatus?.reason || 'Secure local storage is unavailable.');
        }
        const result = await toolOutputTempBridge.writeToolOutputTemp!(record, content);
        if (!result.ok || !result.path) {
          throw new Error(result.error || 'Unable to persist tool output.');
        }
        return result.path;
      },
      restore: persistenceStatus?.durable && toolOutputTempBridge.restoreToolOutputTemp
        ? (handleId, chatSessionId) => toolOutputTempBridge.restoreToolOutputTemp!(handleId, chatSessionId)
        : undefined,
      read: (path, request) => toolOutputTempBridge.readToolOutputTemp!(path, request),
      delete: async path => {
        await toolOutputTempBridge.deleteToolOutputTemp!(path);
      },
      deleteSession: toolOutputTempBridge.deleteChatToolOutputsTemp
        ? async chatSessionId => {
          await toolOutputTempBridge.deleteChatToolOutputsTemp!(chatSessionId);
        }
        : undefined,
      deleteTerminalSession: toolOutputTempBridge.deleteTerminalToolOutputsTemp
        ? async (chatSessionId, terminalSessionId) => {
          await toolOutputTempBridge.deleteTerminalToolOutputsTemp!(chatSessionId, terminalSessionId);
        }
        : undefined,
      deleteTerminalEverywhere: toolOutputTempBridge.deleteTerminalToolOutputsEverywhereTemp
        ? async terminalSessionId => {
          await toolOutputTempBridge.deleteTerminalToolOutputsEverywhereTemp!(terminalSessionId);
        }
        : undefined,
    });
  } else {
    ctx.toolOutputStore.setPersistence?.(undefined);
  }
  await clearChatSessionCancelled(sessionId, huntianBridge);
  if (huntianBridge.aiMcpUpdateSessions) {
    // The bridge surface requires hostId; harness session info keeps it optional.
    await huntianBridge.aiMcpUpdateSessions(
      context.terminalSessions as Parameters<NonNullable<typeof huntianBridge.aiMcpUpdateSessions>>[0],
      sessionId,
    );
  }
  if (attachments?.length && huntianBridge.aiMcpUpdateAttachments) {
    await huntianBridge.aiMcpUpdateAttachments(attachments, sessionId);
  }
  const userSkillsContext = await resolveUserSkillsContext(
    huntianBridge,
    trimmed,
    context.selectedUserSkillSlugs,
  );
  const modelUserText = fitLargeUserInputForModel(trimmed, sessionId, ctx.toolOutputStore);
  const getExecutorContext: () => ExecutorContext = context.getExecutorContext ?? (() => ({
    sessions: context.terminalSessions as ExecutorContext['sessions'],
    workspaceId: context.scopeType === 'workspace' ? context.scopeTargetId : undefined,
    workspaceName: context.scopeType === 'workspace' ? context.scopeLabel : undefined,
  }));
  // ask_user scope: a single-session scope names the machine the question is
  // about; multi-session scopes stay unscoped so the card does not mislead.
  const [singleSession] = context.terminalSessions;
  const toolsBundle = createPolicyOpsToolsBundle({
    bridge: huntianBridge,
    getExecutorContext,
    commandBlocklist: context.commandBlocklist,
    permissionMode: context.globalPermissionMode,
    webSearchConfig: context.webSearchConfig ?? undefined,
    chatSessionId: sessionId,
    toolOutputStore: ctx.toolOutputStore,
    toolResultDedup: ctx.toolResultDedup,
    agentKind: context.agentKind,
    allowedCapabilityIds: context.allowedCapabilityIds,
    turnId: ctx.turnId,
    ...(singleSession
      ? {
        interactionScope: {
          sessionId: singleSession.sessionId,
          ...(singleSession.hostId ? { hostId: singleSession.hostId } : {}),
        },
      }
      : {}),
  });
  const { tools } = toolsBundle;

  // Phase 3: the middleware chain gates every tool call through the permission
  // engine (5-stage evaluation, bypass-immune self-checks, builtin DENY set)
  // and guards the context budget on executed results. Rule persistence in
  // HuntianAgent/policy/rules.json arrives with the data home (Phase 10);
  // until then the engine runs on the shipped builtin rules.
  const permissionEngine = new PermissionEngine();
  const middleware: MiddlewareBase[] = [
    createPermissionMiddleware({
      engine: permissionEngine,
      permissionMode: context.permissionMode ?? context.globalPermissionMode,
    }),
    createToolResultEvictionMiddleware(),
  ];
  const middlewareChain = new MiddlewareChain(middleware);
  const resolveTarget = (args: Record<string, unknown>) => {
    const targetSessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
    const info = targetSessionId
      ? context.terminalSessions.find(session => session.sessionId === targetSessionId)
      : undefined;
    return {
      sessionId: targetSessionId,
      hostId: info?.hostId,
      hostname: info?.hostname,
    };
  };

  const systemPrompt = await middlewareChain.runOnSystemPrompt(buildHuntianSystemPrompt({
    scopeType: context.scopeType,
    scopeLabel: context.scopeLabel,
    hosts: context.terminalSessions,
    permissionMode: context.globalPermissionMode,
    webSearchEnabled: isWebSearchReady(context.webSearchConfig),
    userSkillsContext,
  }));

  if (!context.activeProvider) {
    ui.reportStreamError(sessionId, signal, 'No AI provider configured. Please configure a provider in Settings → AI.');
    return;
  }

  const activeModelId = context.activeModelId || context.activeProvider.defaultModel || '';
  const promptContext = buildPromptContextSnapshot({
    agentKind: context.agentKind,
    providerId: context.activeProvider.providerId,
    modelId: activeModelId,
    permissionMode: context.permissionMode ?? context.globalPermissionMode,
    scopeType: context.scopeType,
    scopeLabel: context.scopeLabel,
    toolNames: Object.keys(tools),
    selectedSkillSlugs: context.selectedUserSkillSlugs,
    systemPrompt,
    webSearchEnabled: isWebSearchReady(context.webSearchConfig),
    hostSessionIds: context.terminalSessions.map(session => session.sessionId),
  });
  ctx.emit({
    id: `context-snapshot-${ctx.turnId}`,
    type: 'context_snapshot',
    snapshot: promptContext,
  } as AgentEvent);
  const continuationContext = createContinuationContext(
    context.activeProvider.id,
    context.activeProvider.providerId,
    activeModelId,
    resolveProviderStyle(context.activeProvider) === 'openai'
      && resolveOpenAIApi(context.activeProvider) === 'responses',
  );

  ui.setStreamingForScope(sessionId, true);

  try {
    const openAIChatAssistantFieldsByMessage = new Map<ModelMessage, OpenAIChatAssistantFields | undefined>();
    const allowStripSignedThinking = providerAllowsAnthropicSignedThinkingRemoval(
      context.activeProvider,
      activeModelId,
    );

    const buildSdkMessages = (
      allMessages: import('../../../types').ChatMessage[],
      includeCurrentUserMessage: boolean,
      sessionContextCompaction = currentSession?.contextCompaction,
    ) => buildCattySdkMessages({
      allMessages,
      contextCompaction: sessionContextCompaction,
      includeCurrentUserMessage,
      trimmed: modelUserText,
      attachments: includeCurrentUserMessage ? attachments : undefined,
      continuationContext,
      chatSessionId: sessionId,
      toolOutputStore: ctx.toolOutputStore,
      fieldsByMessage: openAIChatAssistantFieldsByMessage,
      allowStripAnthropicSignedThinking: allowStripSignedThinking,
    });

    const responseIdleTimeoutSeconds = normalizeResponseIdleTimeoutSeconds(
      context.responseIdleTimeout ?? Number.NaN,
    );
    const responseIdleTimeoutMs = responseIdleTimeoutSeconds * 1000;

    let model;
    try {
      model = protectModel(createModelFromConfig(
        {
          ...context.activeProvider,
          defaultModel: activeModelId,
        },
        {
          getOpenAIChatAssistantFields: () => continuationContext.openAIChatAssistantFields,
          transformOpenAIChatAssistantFields: privacy
            ? fields => redactOpenAIChatAssistantFields(fields, privacy)
            : undefined,
          streamIdleTimeoutMs: responseIdleTimeoutMs,
          chatSessionId: sessionId,
        },
      ), privacy, {
        getOpenAIChatAssistantFields: () => [
          ...openAIChatAssistantFieldsByMessage.values(),
          ...continuationContext.openAIChatAssistantFields,
        ],
      });
    } catch (e) {
      console.error('[huntian-AI] Model creation failed:', e);
      ui.reportStreamError(sessionId, signal, `Model creation failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    const contextWindow = resolveContextWindow({
      provider: context.activeProvider,
      modelId: activeModelId,
      defaultContextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS,
    });
    const maxOutputTokens = context.activeProvider.advancedParams?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const reasoningProviderOptions = applyResponsesApiStatelessStoreOption(
      context.activeProvider,
      buildCattyReasoningProviderOptions(
        context.activeProvider,
        resolveEffectiveCattyReasoningEffort(
          context.reasoningEffort,
          context.activeProvider?.advancedParams?.reasoningEffort,
        ),
        activeModelId,
      ),
    );
    const preserveStatelessResponsesReasoning = reasoningProviderOptions?.openai?.store === false;
    // Anthropic-compatible providers validate signed thinking blocks across
    // turns; keep replayed reasoning parts instead of pruning them.
    const preserveAnthropicThinkingReplay = resolveProviderStyle(context.activeProvider) === 'anthropic';
    const preserveReasoningForStream = preserveStatelessResponsesReasoning || preserveAnthropicThinkingReplay;
    const reasoningReserveTokens = estimateReasoningOutputReserve(reasoningProviderOptions);
    const compactionMaxOutputTokens = maxOutputTokens + reasoningReserveTokens;
    const providerId = context.activeProvider.providerId;
    const outputReserveTokens = Math.min(maxOutputTokens, Math.ceil(contextWindow * 0.05));
    const getRequestReserveTokens = () => outputReserveTokens + estimateUnknownTokens({
      systemPrompt,
      toolNames: Object.keys(tools),
      openAIChatAssistantFields: Array.from(openAIChatAssistantFieldsByMessage.values()),
    }, providerId);

    const prepareMessagesForStream = (messages: ModelMessage[]): ModelMessage[] => {
      const pruned = prepareCattyMessagesForStream(messages, {
        preserveReasoning: preserveReasoningForStream,
      });
      continuationContext.openAIChatAssistantFields = collectOpenAIChatAssistantFieldsForMessages(
        pruned,
        openAIChatAssistantFieldsByMessage,
      );
      return pruned;
    };

    const compactMessages = async (
      messages: ModelMessage[],
      options: {
        force?: boolean;
        compressForRequestTooLargeRetry?: boolean;
        protectRecentMessages?: number;
      },
    ) => {
      const pendingHandles = ctx.toolOutputStore.listPendingHandles(sessionId);
      const sessionStateText = ctx.sessionStateStore.toReinjectionText(sessionId);
      return compactCattyMessages({
        messages,
        sessionId,
        chatSessionId: sessionId,
        provider: context.activeProvider,
        modelId: activeModelId || context.activeProvider?.defaultModel,
        reservedTokens: getRequestReserveTokens,
        maxOutputTokens: compactionMaxOutputTokens,
        model,
        toolOutputStore: ctx.toolOutputStore,
        abortSignal: signal,
        trigger: options.force ? 'force' : options.compressForRequestTooLargeRetry ? '413-retry' : 'pre-turn',
        force: options.force,
        compressForRequestTooLargeRetry: options.compressForRequestTooLargeRetry,
        protectRecentMessages: options.protectRecentMessages,
        onCompactionStart: (trigger) => {
          ctx.emit({
            id: `compaction-start-${Date.now()}`,
            type: 'compaction_start',
            sessionId,
            chatSessionId: sessionId,
            timestamp: Date.now(),
            trigger,
          } as AgentEvent);
        },
        onCompaction: (trace) => {
          ctx.emit({
            id: `compaction-${Date.now()}`,
            type: 'compaction',
            trace,
          } as AgentEvent);
          if (options.compressForRequestTooLargeRetry && trace.did413Fallback) {
            console.warn('[huntian-AI] Request content compressed after forced context compaction.');
          }
        },
        reinjection: {
          permissionMode: context.permissionMode ?? context.globalPermissionMode,
          sessionStateText,
          sessionScopeSummary: pendingHandles.length
            ? `Pending tool output handles: ${pendingHandles.map(h => h.id).join(', ')}`
            : undefined,
        },
      });
    };

    const emitContextSnapshot = (messages: ModelMessage[]) => {
      ctx.emit({
        id: `context-snapshot-${Date.now()}-${ctx.turnId}`,
        type: 'context_snapshot',
        snapshot: {
          ...promptContext,
          contextWindow,
          estimatedInputTokens: computeTotalInputTokens({
            messages,
            providerId,
            systemPrompt,
            toolNames: Object.keys(tools),
          }),
        },
      } as AgentEvent);
    };

    if (context.forceCompaction) {
      const uiMessages = currentSession?.messages ?? [];
      const compactedMessageCount = findSafeChatMessageCompactionSplitIndex(
        uiMessages,
        DEFAULT_PROTECT_RECENT_MESSAGES,
      );
      if (compactedMessageCount <= 0) {
        emitContextSnapshot(prepareMessagesForStream(buildSdkMessages(uiMessages, false)));
        return;
      }

      const headSdkMessages = buildSdkMessages(
        uiMessages.slice(0, compactedMessageCount),
        false,
        undefined,
      );
      const compacted = await compactMessages(headSdkMessages, {
        force: true,
        protectRecentMessages: 0,
      });
      if (compacted.summary) {
        const nextCompaction = {
          summary: compacted.summary,
          compactedMessageCount,
        };
        ui.persistContextCompaction?.(sessionId, nextCompaction);
        emitContextSnapshot(prepareMessagesForStream(
          buildSdkMessages(uiMessages, false, nextCompaction),
        ));
      } else {
        emitContextSnapshot(prepareMessagesForStream(buildSdkMessages(uiMessages, false)));
      }
      return;
    }

    let messagesForStream = buildSdkMessages(currentSession?.messages ?? [], true);
    messagesForStream = (await compactMessages(messagesForStream, {})).messages;
    messagesForStream = prepareMessagesForStream(messagesForStream);
    emitContextSnapshot(messagesForStream);

    const runtimeContext = createInitialCattyRuntimeContext({
      agentKind: context.agentKind,
      chatSessionId: sessionId,
      turnId: ctx.turnId,
      providerId: context.activeProvider?.providerId,
      modelId: activeModelId,
      permissionMode: context.permissionMode ?? context.globalPermissionMode,
      scopeType: context.scopeType,
      scopeLabel: context.scopeLabel,
      userGoal: extractLatestUserGoal(messagesForStream),
      promptContext,
    });

    const endpoint = resolveProviderEndpoint(
      context.activeProvider,
      resolveProviderStyle(context.activeProvider),
      undefined,
    );
    const promptCache = createCattyPromptCache(systemPrompt, model.provider, endpoint);

    const advancedParams = context.activeProvider?.advancedParams;
    const runLoop = (streamMessages: ModelMessage[], streamAssistantMsgId: string) => runPolicyOpsLoop({
      model,
      systemInstructions: promptCache.instructions,
      toolsBundle,
      messages: streamMessages,
      signal,
      maxSteps: maxIterations,
      modelId: activeModelId,
      providerId: context.activeProvider?.providerId,
      chatSessionId: sessionId,
      turnId: ctx.turnId,
      assistantMsgId: streamAssistantMsgId,
      permissionMode: runtimeContext.permissionMode,
      runtimeContext,
      callOptions: {
        ...(advancedParams?.maxTokens != null ? { maxOutputTokens: advancedParams.maxTokens } : {}),
        ...(advancedParams?.temperature != null ? { temperature: advancedParams.temperature } : {}),
        ...(advancedParams?.topP != null ? { topP: advancedParams.topP } : {}),
        ...(advancedParams?.frequencyPenalty != null ? { frequencyPenalty: advancedParams.frequencyPenalty } : {}),
        ...(advancedParams?.presencePenalty != null ? { presencePenalty: advancedParams.presencePenalty } : {}),
        ...(reasoningProviderOptions
          ? { providerOptions: reasoningProviderOptions as SharedV4ProviderOptions }
          : {}),
      },
      prepareMessages: promptCache.enabled ? messages => promptCache.prepareMessages(messages) : undefined,
      prepareStep: async ({ stepNumber, messages, runtimeContext: stepRuntimeContext }) => {
        const prepared = await prepareStepContext({
          messages,
          stepNumber,
          sessionId,
          chatSessionId: sessionId,
          providerId: context.activeProvider?.providerId,
          modelId: activeModelId,
          contextWindow,
          reservedTokens: getRequestReserveTokens(),
          maxOutputTokens: compactionMaxOutputTokens,
          toolOutputStore: ctx.toolOutputStore,
          runtimeContext: stepRuntimeContext,
          onEvent: (event) => ctx.emit(event),
        });
        // Prefix-mutating step prep invalidates Anthropic preserved-thinking
        // signatures on the retained tail (#4073).
        let stepMessages = prepared.messages;
        if (preserveAnthropicThinkingReplay && prepared.didAdjust && allowStripSignedThinking) {
          const stripped = stripAnthropicSignedReasoningParts(stepMessages);
          if (stripped.didStrip) {
            console.warn('[huntian-AI] Stripped Anthropic signed thinking after step context mutate (#4073)');
            stepMessages = stripped.messages;
          }
        }
        // Never replace the step prompt with [] (#4102).
        if (stepMessages.length === 0 && messages.length > 0) {
          console.warn('[huntian-AI] prepareStep produced empty messages; keeping prior step messages (#4102)');
          stepMessages = messages;
        }
        emitContextSnapshot(stepMessages);
        return {
          messages: stepMessages,
          runtimeContext: prepared.runtimeContext,
        };
      },
      continuationContext,
      middleware,
      resolveTarget,
      emit: event => ctx.emit(event),
      ui: {
        addMessageToSession: ui.addMessageToSession,
        updateMessageById: ui.updateMessageById,
      },
    });

    const resetAssistantForRetry = () => {
      ui.updateMessageById(sessionId, assistantMsgId, msg => ({
        ...msg,
        content: '',
        thinking: undefined,
        thinkingDurationMs: undefined,
        providerContinuation: undefined,
        toolCalls: undefined,
        errorInfo: undefined,
        executionStatus: undefined,
        pendingApproval: undefined,
      }));
    };

    const beginRetryAssistantMessage = (): string => {
      const retryAssistantMsgId = generateId();
      ui.addMessageToSession(sessionId, {
        id: retryAssistantMsgId,
        role: 'assistant',
        content: '',
        timestamp: Date.now(),
        model: activeModelId || context.activeProvider?.defaultModel || '',
        providerId: context.activeProvider?.providerId,
      });
      return retryAssistantMsgId;
    };

    try {
      await runLoop(messagesForStream, assistantMsgId);
    } catch (streamErr) {
      if (signal.aborted) {
        throw streamErr;
      }

      if (isRequestTooLargeError(streamErr)) {
        console.warn('[huntian-AI] Request hit HTTP 413; forcing context compaction and retrying once.', streamErr);
        const hadToolProgress = hadToolProgressBeforeRequestTooLarge(streamErr);
        let retryBaseMessages = messagesForStream;
        let retryAssistantMsgId = assistantMsgId;
        let preservedWriteFingerprints: string[] = [];
        if (hadToolProgress) {
          const latestSession = ui.getLatestSession?.(sessionId);
          if (latestSession) {
            preservedWriteFingerprints = collectPreservedTerminalWriteFingerprints(
              latestSession.messages,
              assistantMsgId,
              sessionId,
            );
            retryBaseMessages = buildSdkMessages(latestSession.messages, false, latestSession.contextCompaction);
          }
          retryAssistantMsgId = beginRetryAssistantMessage();
        } else {
          resetAssistantForRetry();
        }
        ctx.toolResultDedup.enableWriteReplay(preservedWriteFingerprints);
        const retryMessages = prepareMessagesForStream((await compactMessages(retryBaseMessages, {
          force: true,
          compressForRequestTooLargeRetry: true,
        })).messages);
        emitContextSnapshot(retryMessages);
        await runLoop(retryMessages, retryAssistantMsgId);
      } else if (
        preserveAnthropicThinkingReplay
        && isInvalidAnthropicThinkingSignatureError(streamErr)
      ) {
        console.warn(
          '[huntian-AI] Anthropic thinking signature invalid after prefix mutate; stripping signed reasoning and retrying once (#4073).',
          streamErr,
        );
        const hadToolProgress = hadToolProgressBeforeRequestTooLarge(streamErr);
        let retryBaseMessages = messagesForStream;
        let retryAssistantMsgId = assistantMsgId;
        let preservedWriteFingerprints: string[] = [];
        if (hadToolProgress) {
          const latestSession = ui.getLatestSession?.(sessionId);
          if (latestSession) {
            preservedWriteFingerprints = collectPreservedTerminalWriteFingerprints(
              latestSession.messages,
              assistantMsgId,
              sessionId,
            );
            retryBaseMessages = buildSdkMessages(latestSession.messages, false, latestSession.contextCompaction);
            retryBaseMessages = prepareMessagesForStream(retryBaseMessages);
          }
          retryAssistantMsgId = beginRetryAssistantMessage();
        } else {
          resetAssistantForRetry();
        }
        const stripped = stripAnthropicSignedReasoningParts(retryBaseMessages);
        if (!stripped.didStrip) {
          throw streamErr;
        }
        ctx.toolResultDedup.enableWriteReplay(preservedWriteFingerprints);
        const retryMessages = stripped.messages;
        emitContextSnapshot(retryMessages);
        await runLoop(retryMessages, retryAssistantMsgId);
      } else {
        throw streamErr;
      }
    }
  } catch (err) {
    console.error('[huntian-AI] turn error:', err);
    ui.reportStreamError(sessionId, signal, err);
  } finally {
    ui.updateLastMessage(sessionId, msg => msg.statusText ? { ...msg, statusText: '' } : msg);
    ui.setStreamingForScope(sessionId, false);
    context.autoTitleSession(sessionId, context.titleText ?? trimmed);
  }
}

export const policyOpsTurnDriver = new PolicyOpsTurnDriver();
export const POLICY_OPS_DISPLAY_NAME = descriptor.displayName ?? '混天 huntian-AI';
