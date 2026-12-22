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
  buildAgentReasoningProviderOptions,
  estimateReasoningOutputReserve,
  resolveEffectiveAgentReasoningEffort,
} from '../../../reasoning';
import { createModelFromConfig, resolveProviderEndpoint } from '../../../sdk/providers';
import type { ExecutorContext } from '../../../agentBridge';
import type { SharedV4ProviderOptions } from '@ai-sdk/provider';
import { createInitialAgentRuntimeContext } from '../../runtimeContext';
import { prepareStepContext, extractLatestUserGoal } from '../../contextManager';
import {
  compactAgentMessages,
  prepareAgentMessagesForStream,
} from '../../messageRuntime';
import { computeTotalInputTokens, DEFAULT_MAX_OUTPUT_TOKENS } from '../../contextBudget';
import { clearChatSessionCancelled } from '../../agentStop';
import { isInvalidAnthropicThinkingSignatureError, isRequestTooLargeError } from '../../../errorClassifier';
import { hadToolProgressBeforeRequestTooLarge } from '../../../requestTooLargeRetry';
import {
  providerAllowsAnthropicSignedThinkingRemoval,
  stripAnthropicSignedReasoningParts,
} from '../../anthropicThinkingBinding';
import { getHuntianBridge, generateId, resolveUserSkillsContext } from '../../../aiChatStreamingSupport';
import { prepareTurnMedia } from '../../../multimodal';
import {
  buildAgentSdkMessages,
  collectOpenAIChatAssistantFieldsForMessages,
  collectPreservedTerminalWriteFingerprints,
  createContinuationContext,
} from '../messageBuilder';
import { fitLargeUserInputForModel } from '../../largeUserInput';
import { buildPromptContextSnapshot } from '../../promptContextSnapshot';
import {
  initializeModelPrivacy,
  protectModel,
  redactOpenAIChatAssistantFields,
  type ModelPrivacyBridge,
} from '../../modelPrivacy';
import { createAgentPromptCache } from '../../promptCache';
import { getBackendDescriptor } from '../../backendRegistry';
import { MiddlewareChain } from '../../middleware/chain';
import { createPermissionMiddleware } from '../../middleware/permissionMiddleware';
import { createToolResultEvictionMiddleware } from '../../middleware/toolResultEvictionMiddleware';
import { createPlanModeMiddleware } from '../../middleware/planModeMiddleware';
import { createAuditMiddleware } from '../../middleware/auditMiddleware';
import type { SelfCheckRegistry } from '../../policy/permissionEngine';
import {
  createBridgeMcpPoolBridge,
  getMcpToolPool,
} from '../../mcpClient/mcpToolPool';
import type { McpBridgeSurface } from '../../mcpClient/mcpToolPool';
import {
  createBridgePluginToolBridge,
  createPluginToolPool,
} from '../../externalTools/pluginToolPool';
import type { PluginBridgeSurface } from '../../externalTools/pluginToolPool';
import { mergeExternalToolSnapshots } from '../../externalTools/merge';
import { EMPTY_EXTERNAL_TOOL_SNAPSHOT } from '../../externalTools/types';
import type { ExternalToolSnapshot } from '../../externalTools/types';
import { createInstructionsMiddleware } from '../../memory/instructionsMiddleware';
import {
  createMemoryMiddleware,
  type MemoryInjectionQuery,
} from '../../memory/memoryMiddleware';
import type { MemoryTurnHost } from '../../memory/memoryTools';
import { buildMemoryInjectionQuery, resolveTurnMemoryHosts } from '../../memory/turnHosts';
import { globalOpsPlanStore, sharedPlanGrantStore } from '../../policy/planStore';
import { initGlobalPlanPersistence } from '../../policy/planPersistence';
import { initGlobalAuditLog } from '../../policy/auditLog';
import { createOperatorPermissionEngine } from '../../policy/operatorRules';
import type { ActingContext } from '../../middleware/types';
import { requestInteraction } from '../../../shared/interaction/gate';
import { createFleetSessions } from '../../fleet/sessionRegistry';
import { createFleetSessionScope } from '../../orchestration/fleetScope';
import type { RolloutGateRequest, StepSessionResolution } from '../../orchestration/waveScheduler';
import type { MiddlewareBase } from '../../middleware/types';
import { buildHuntianSystemPrompt } from './promptBuilder';
import { createPolicyOpsToolsBundle } from './opsTools';
import { createAgentSpawnTool } from './opsTools/agentSpawnTool';
import {
  getSubagentEventBus,
  getSubagentRegistry,
  readSubagentSettings,
  resolveAgentDefinition,
  type SubagentBridge,
} from '../../subagent/subagentRuntime';
import { runPolicyOpsLoop } from './policyOpsLoop';
import { createActivityRecorder } from './activityRecorder';
import { createToolRunner, type ToolRunner } from './toolExecutor';
import { createProgressGuard } from './progressGuard';
import type { AgentEvent } from '../../types';
import type { PolicyOpsTurnInput, TurnDriver, TurnDriverContext } from '../types';

/**
 * interactions.md §4.6 — parked (deferred) questions are re-raised at every
 * turn start as fresh non-blocking interactions: answered results drain into
 * `userNotices` (injected as user messages mid-turn), deferrals stay parked,
 * dismissals unpark for good.
 */
function reissueParkedQuestions(chatSessionId: string, userNotices: string[]): void {
  for (const question of globalOpsPlanStore.getParkedQuestions(chatSessionId)) {
    const newInteractionId = globalOpsPlanStore.reissueParkedQuestion(question.interactionId);
    if (!newInteractionId) continue;
    requestInteraction({
      ...question.request,
      interactionId: newInteractionId,
      // The re-raise must outlive this turn — that is the point of parking.
      persistence: 'session',
    })
      .then((answer) => {
        if (answer.status === 'answered') {
          globalOpsPlanStore.recordParkedAnswer(chatSessionId, question.interactionId, answer);
          userNotices.push(...globalOpsPlanStore.takeParkedAnswerMessages(chatSessionId));
        } else if (answer.status !== 'deferred') {
          globalOpsPlanStore.unparkQuestion(question.interactionId);
        }
      })
      .catch(() => {
        // A gate failure leaves the question parked for the next turn.
      });
  }
}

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
  // Idempotent: hydrates plans + parked questions from disk before the turn
  // reads the store (spec.md §3 — plans survive restarts).
  await initGlobalPlanPersistence();
  // Durable execution audit (spec.md §3.1); undefined without the preload
  // surface, in which case the turn simply runs without audit records.
  const auditLog = initGlobalAuditLog();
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
  // Delegated plugin-host turn (`plugin-agent:*`): the host projects a fixed
  // contract surface, so the turn runs catalog-capabilities only — no harness
  // meta tools, no external tool pools, no sidebar approval/memory/instructions
  // plumbing. The plugin host's own permission engine gates every action.
  const delegated = Boolean(context.delegationTag);
  // Delegated turns run without the user skill library: the host projects a
  // fixed capability surface, not the sidebar's skill selection.
  const userSkillsContext = delegated ? '' : await resolveUserSkillsContext(
    huntianBridge,
    trimmed,
    context.selectedUserSkillSlugs,
  );
  const modelUserText = fitLargeUserInputForModel(trimmed, sessionId, ctx.toolOutputStore);
  // The fleet's ephemeral sessions are scoped to this turn: a rollout that
  // halts closes exactly the connections it dialed, never another chat's.
  const fleetScope = createFleetSessionScope({
    openSessions: () => context.terminalSessions as ExecutorContext['sessions'],
    pool: () => createFleetSessions(),
    signal,
  });
  // The turn's session scope: the user's own sessions plus the ones a rollout
  // dialed for itself. The headless ones have to be in scope — a call whose
  // session is outside the scope is refused before it runs, so a machine the
  // rollout dialed would otherwise be unreachable.
  const baseExecutorContext = context.getExecutorContext;
  const getExecutorContext: () => ExecutorContext = baseExecutorContext
    ? () => {
      const base = baseExecutorContext();
      return { ...base, sessions: [...base.sessions, ...fleetScope.dialedSessions()] };
    }
    : () => ({
      sessions: [
        ...(context.terminalSessions as ExecutorContext['sessions']),
        ...fleetScope.dialedSessions(),
      ],
      workspaceId: context.scopeType === 'workspace' ? context.scopeTargetId : undefined,
      workspaceName: context.scopeType === 'workspace' ? context.scopeLabel : undefined,
    });
  // ask_user scope: a single-session scope names the machine the question is
  // about; multi-session scopes stay unscoped so the card does not mislead.
  const [singleSession] = context.terminalSessions;
  // Memory scope resolution (huntianAgent.md §write-protocol step 1). The
  // turn's bound target session wins; a multi-host turn narrows to the single
  // host the session state has actually touched, else stays ambiguous — the
  // tool layer refuses to guess.
  const resolveMemoryHosts = (): MemoryTurnHost[] => resolveTurnMemoryHosts(
    context.terminalSessions,
    Object.keys(ctx.sessionStateStore.get(sessionId).activeHosts),
  );
  const resolveMemoryQuery = (): MemoryInjectionQuery => buildMemoryInjectionQuery(resolveMemoryHosts());
  const effectivePermissionMode = context.permissionMode ?? context.globalPermissionMode;
  // plan_propose (built with the bundle) needs the ToolRunner, which needs the
  // bundle — the ref breaks the cycle; it is assigned right after the chain
  // exists, before the loop can invoke any tool.
  const planExec: { runner?: ToolRunner } = {};
  // User-role messages injected at the next step boundary: plan rejections and
  // late answers to parked questions (spec.md §3 rejection semantics).
  const userNotices: string[] = [];
  // The activity panel is fed from the event stream, not from the tool layer:
  // every event that has a user-visible shape becomes an activity on the
  // assistant message. A retry starts a fresh assistant message, so the id is
  // resolved when the activity is written.
  let activeAssistantMsgId = assistantMsgId;
  const activityRecorder = createActivityRecorder({
    chatSessionId: sessionId,
    getAssistantMsgId: () => activeAssistantMsgId,
    updateMessageById: ui.updateMessageById,
  });
  const emitTurnEvent: TurnDriverContext['emit'] = (partial) => {
    activityRecorder.record({
      id: partial.id ?? '',
      type: partial.type,
      sessionId: partial.sessionId ?? sessionId,
      chatSessionId: partial.chatSessionId ?? sessionId,
      backend: partial.backend ?? 'policy-ops',
      timestamp: partial.timestamp ?? Date.now(),
      turnId: partial.turnId ?? ctx.turnId,
      ...partial,
    } as AgentEvent);
    ctx.emit(partial);
  };
  // Phase 9 — external tools (spec.md §8). The MCP pool is refreshed before
  // the tool surface is built, so the discovered tools are in the model's
  // first request. An unreachable server falls back to its cached tool list
  // (badged stale) instead of dropping out of the pool.
  const mcpPoolBridge = delegated ? undefined : createBridgeMcpPoolBridge(
    huntianBridge as typeof huntianBridge & McpBridgeSurface,
  );
  const mcpPool = mcpPoolBridge
    ? getMcpToolPool(sessionId, { bridge: mcpPoolBridge })
    : undefined;
  if (mcpPool) {
    await mcpPool.refresh().catch(() => undefined);
  }
  // Plugin-contributed tools (spec.md §8.2) are the second external source.
  // The pool holds no connection state, so it is built per turn and refreshed
  // once; the snapshot then stays stable across the loop's steps.
  const pluginToolBridge = delegated ? undefined : createBridgePluginToolBridge(
    huntianBridge as typeof huntianBridge & PluginBridgeSurface,
  );
  const pluginPool = pluginToolBridge ? createPluginToolPool(pluginToolBridge) : undefined;
  if (pluginPool) {
    await pluginPool.refresh().catch(() => undefined);
  }
  // The two sources are merged so a model-visible name is unique across both;
  // an MCP server and a plugin can otherwise sanitize to the same name.
  const externalTools = (): ExternalToolSnapshot => mergeExternalToolSnapshots(
    mcpPool?.snapshot() ?? EMPTY_EXTERNAL_TOOL_SNAPSHOT,
    pluginPool?.snapshot() ?? EMPTY_EXTERNAL_TOOL_SNAPSHOT,
  );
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
    delegated,
    turnId: ctx.turnId,
    externalTools: () => externalTools(),
    memory: { getTurnHosts: resolveMemoryHosts },
    // An unattended turn has nobody to answer a question or to hold a plan.
    noQuestions: context.unattended === true,
    ...(singleSession
      ? {
        interactionScope: {
          sessionId: singleSession.sessionId,
          ...(singleSession.hostId ? { hostId: singleSession.hostId } : {}),
        },
      }
      : {}),
    planExecution: {
      inspectTitle: ui.translate?.('ai.plan.inspectButton'),
      probeTitle: ui.translate?.('ai.plan.verifyButton'),
      getRunner: () => planExec.runner,
      emit: event => emitTurnEvent(event),
      permissionMode: effectivePermissionMode,
      pushUserNotice: text => userNotices.push(text),
      ...(auditLog ? { audit: auditLog } : {}),
      // Session acquisition (spec.md §3.1): an already-open session for the host
      // wins; otherwise the fleet pool dials a headless one from vault
      // credentials — no tab, and closed again when the rollout ends. A host
      // that is neither open nor in the vault is a HOST failure, never a plan
      // abort.
      resolveSession: async (host): Promise<StepSessionResolution> => fleetScope.resolve(host),
      releaseSessions: async () => {
        await fleetScope.releaseAll();
      },
      requestGateApproval: async (request: RolloutGateRequest): Promise<boolean> => {
        const answer = await requestInteraction({
          interactionId: `rollout-gate_${request.planId}_${request.stepId}_b${request.batch}_${generateId()}`,
          // `select`, not `confirm`: a huntian `confirm` is only rendered inside
          // its tool-call card (it carries `metadata.approval`), so a bare one
          // would never reach the user and the gate would hang.
          kind: 'select',
          source: 'huntian',
          backend: 'policy-ops',
          chatSessionId: sessionId,
          turnId: ctx.turnId,
          title: `Release the next batch of "${request.title}"?`,
          description: request.outcomes.join('\n'),
          why: `Batch ${request.batch + 1} finished on ${request.hosts.length === 0
            ? 'no host'
            : request.hosts.join(', ')}. The rollout health gate is set to ask you before continuing.`,
          options: [
            { value: 'continue', label: 'Continue the rollout' },
            { value: 'halt', label: 'Stop here', description: 'The remaining hosts are not touched.' },
          ],
          // The gate outlives the turn: a rollout can run long enough for the
          // model to finish while the user is still reading the outcomes.
          persistence: 'session',
          allowDefer: false,
        });
        if (answer.status !== 'answered') return false;
        // The card submits the chosen option's stable value. Anything else —
        // a typed-in "other", a timeout, a cancelled card — holds the fleet back.
        return answer.value === 'continue';
      },
    },
  });
  // The equipped set can change mid-turn, so the request-size estimate must
  // track the CURRENT tool declarations, not a static list.
  const currentToolNames = (): string[] =>
    toolsBundle.buildDeclarations().map(declaration => declaration.name);

  // The snapshot describes the request the model actually sees, so it is
  // rebuilt once the tool surface is final.
  const buildTurnContextSnapshot = () => buildPromptContextSnapshot({
    agentKind: context.agentKind,
    providerId: context.activeProvider.providerId,
    modelId: activeModelId,
    permissionMode: context.permissionMode ?? context.globalPermissionMode,
    scopeType: context.scopeType,
    scopeLabel: context.scopeLabel,
    toolNames: currentToolNames(),
    selectedSkillSlugs: context.selectedUserSkillSlugs,
    systemPrompt,
    webSearchEnabled: isWebSearchReady(context.webSearchConfig),
    hostSessionIds: context.terminalSessions.map(session => session.sessionId),
  });

  const emitTurnContextSnapshot = (): void => {
    emitTurnEvent({
      id: `context-snapshot-${ctx.turnId}`,
      type: 'context_snapshot',
      snapshot: buildTurnContextSnapshot(),
    } as AgentEvent);
  };

  // Phase 3: the middleware chain gates every tool call through the permission
  // engine (5-stage evaluation, bypass-immune self-checks, builtin DENY set)
  // and guards the context budget on executed results. The engine runs on the
  // operator's rule set from HuntianAgent/policy/rules.json, falling back to
  // the shipped builtin DENY set when that file cannot be read.
  // An external tool that declares itself safe opts out of the conservative
  // default self-check explicitly (§2.1) — the opt-out is registered per
  // capability id, so it can never widen the blast radius of another tool.
  const externalSelfChecks: SelfCheckRegistry = {};
  for (const binding of externalTools().bindings) {
    if (binding.policy.selfCheck === 'none') {
      externalSelfChecks[binding.capabilityId] = 'none';
    }
  }
  // The operator's own rule set (HuntianAgent/policy/rules.json) is the rule
  // set the engine evaluates against; the shipped builtin DENY set is only
  // the fallback when the file cannot be read.
  const permissionEngine = await createOperatorPermissionEngine({
    planGrants: sharedPlanGrantStore,
    selfChecks: externalSelfChecks,
  });
  // Shared identity fields for permission-decision audit records (spec.md §11:
  // the export must show the decision behind every call).
  const auditCallBase = (ctx: ActingContext) => ({
    turnId: ctx.turnId,
    capabilityId: ctx.call.capabilityId,
    toolName: ctx.call.toolName,
    toolCallId: ctx.call.toolCallId,
    ...(ctx.call.plan ? { planId: ctx.call.plan.planId, stepId: ctx.call.plan.stepId } : {}),
    ...(ctx.call.target ? { target: ctx.call.target } : {}),
  });
  const middleware: MiddlewareBase[] = [
    // Delegated turns carry none of the sidebar governance stack: the plugin
    // host's own permission engine gates every action at the IPC boundary (no
    // approval card could be rendered), and the plan/memory/instructions
    // surfaces are not exposed to the delegated model at all.
    ...(delegated ? [] : [createPermissionMiddleware({
      engine: permissionEngine,
      permissionMode: effectivePermissionMode,
      // A turn with an approved scope asks nobody: the operator's card already
      // said which machine the turn may work on.
      ...(context.scopeGrant ? { scopeGrant: context.scopeGrant } : {}),
      ...(auditLog
        ? {
          onDecision: (ctx, event) => {
            auditLog.record(sessionId, {
              ...auditCallBase(ctx),
              kind: 'permission-decision',
              decision: {
                behavior: event.decision.behavior,
                ...(event.decision.ruleId ? { ruleId: event.decision.ruleId } : {}),
                source: event.decision.source,
                reason: event.decision.reason,
                ...(event.approval ? { approval: event.approval } : {}),
              },
            });
          },
        }
        : {}),
    })]),
    createToolResultEvictionMiddleware(),
    // Outside the permission middleware in onActing: the plan-mode denial must
    // short-circuit before the permission engine spends grants or raises cards.
    ...(delegated ? [] : [createPlanModeMiddleware({
      ...(!context.unattended ? {
        pausedPlanNotice: recovery => recovery
          ? ui.translate?.(recovery === 'unknown' ? 'ai.plan.unknownBody' : 'ai.plan.verifyBody') ?? 'Check the paused plan before proceeding.'
          : ui.translate?.('ai.plan.repeatedProposal')
          ?? 'The old plan is paused. No replacement was created. Resume it for fresh approval or end it before proposing another plan. Ending does not roll back changes.',
      } : {}),
      ...(auditLog
        ? {
          onDenial: (ctx, reason) => {
            auditLog.record(sessionId, {
              ...auditCallBase(ctx),
              kind: 'permission-decision',
              decision: { behavior: 'deny', source: 'plan-mode', reason },
            });
          },
        }
        : {}),
    })]),
    // Phase 10 — long-term memory (huntianAgent.md §memory): index-only
    // injection under one staleness banner, plus the human-owned
    // INSTRUCTIONS.md appended to the system prompt on every turn.
    ...(delegated ? [] : [
      createMemoryMiddleware({ getQuery: resolveMemoryQuery }),
      createInstructionsMiddleware(),
    ]),
    // Registered last = outermost: the audit middleware observes every call,
    // including the ones the middlewares above deny inside it (spec.md §3.1).
    ...(auditLog ? [createAuditMiddleware({ audit: auditLog })] : []),
  ];
  const middlewareChain = new MiddlewareChain(middleware);
  const resolveTarget = (args: Record<string, unknown>) => {
    const targetSessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
    const info = targetSessionId
      ? getExecutorContext().sessions.find(session => session.sessionId === targetSessionId)
      : undefined;
    return {
      sessionId: targetSessionId,
      hostId: info?.hostId,
      hostname: info?.hostname,
    };
  };
  // One shared runner: the loop's live tool calls and the wave scheduler's
  // approved-step replays go through the identical acting path (spec.md §3.1).
  planExec.runner = createToolRunner({
    translate: ui.translate,
    chain: middlewareChain,
    toolsBundle,
    signal,
    chatSessionId: sessionId,
    turnId: ctx.turnId,
    permissionMode: effectivePermissionMode,
    resolveTarget,
    onExecution: (phase, call, hostId) => emitTurnEvent({
      id: `execution-${phase}-${generateId()}`, type: 'tool_execution', phase,
      ...call, ...(hostId ? { hostId } : {}),
    } as AgentEvent),
  });

  const systemPrompt = await middlewareChain.runOnSystemPrompt(buildHuntianSystemPrompt({
    scopeType: context.scopeType,
    scopeLabel: context.scopeLabel,
    hosts: context.terminalSessions,
    permissionMode: context.globalPermissionMode,
    webSearchEnabled: isWebSearchReady(context.webSearchConfig),
    userSkillsContext,
    delegated,
    equippedGroups: toolsBundle.equipped.get().groups
      .filter(group => group.enabled)
      .map(group => ({
        id: group.id,
        label: group.label,
        capabilityCount: group.capabilityIds.length,
      })),
  }));

  if (!context.activeProvider) {
    if (ctx.outcome) ctx.outcome.failed = !signal.aborted;
    ui.reportStreamError(sessionId, signal, 'No AI provider configured. Please configure a provider in Settings → AI.');
    return;
  }

  const activeModelId = context.activeModelId || context.activeProvider.defaultModel || '';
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

    const media = context.forceCompaction || delegated || context.unattended ? undefined : await prepareTurnMedia({
      attachments,
      history: currentSession?.messages.slice(currentSession.contextCompaction?.compactedMessageCount ?? 0) ?? [],
      providerId: context.activeProvider.id,
      text: modelUserText,
      signal,
      privacy: privacy?.enabled ?? false,
    });
    const buildSdkMessages = (
      allMessages: import('../../../types').ChatMessage[],
      includeCurrentUserMessage: boolean,
      sessionContextCompaction = currentSession?.contextCompaction,
    ) => buildAgentSdkMessages({
      allMessages,
      contextCompaction: sessionContextCompaction,
      includeCurrentUserMessage,
      trimmed: modelUserText,
      media,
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

    // Delegated plugin-host turns: main binds the model lease to this exact
    // request identity (sdk/providers.ts validates it; aiBridge enforces it).
    const delegatedRequestIdPrefix = sessionId.startsWith('plugin-agent:') && context.delegationTag
      ? `agent-model_${sessionId.slice('plugin-agent:'.length)}_${context.delegationTag}_`
      : undefined;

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
          requestIdPrefix: delegatedRequestIdPrefix,
        },
      ), privacy, {
        getOpenAIChatAssistantFields: () => [
          ...openAIChatAssistantFieldsByMessage.values(),
          ...continuationContext.openAIChatAssistantFields,
        ],
      });
    } catch (e) {
      console.error('[huntian-AI] Model creation failed:', e);
      // The snapshot still describes the request that was attempted.
      emitTurnContextSnapshot();
      if (ctx.outcome) ctx.outcome.failed = !signal.aborted;
      ui.reportStreamError(sessionId, signal, `Model creation failed: ${e instanceof Error ? e.message : String(e)}`);
      return;
    }

    // Phase 8 — subagents (spec.md §7). The spawn tool needs the model, which
    // exists only now, so it joins the tool surface after the bundle was
    // built. It is a harness meta tool: it never reaches the capability
    // catalog, so no other agent surface gains a spawning tool.
    // The agent-domain bridge surface is optional: without the data home the
    // spawn tool falls back to the compiled-in defaults.
    // Delegated turns never spawn subagents: the host projection has no
    // surface for them and the bundle's registration seam is inert there.
    // An unattended turn never spawns them either: a subagent runs its own
    // turn without the approved scope, so every write it made would be
    // refused.
    if (!delegated && !context.unattended) {
      const subagentBridge = huntianBridge as typeof huntianBridge & SubagentBridge;
      const subagentSettings = await readSubagentSettings(subagentBridge);
      toolsBundle.registerHarnessTool(createAgentSpawnTool({
        parentBundle: toolsBundle,
        model,
        modelId: activeModelId,
        providerId: context.activeProvider.providerId,
        chatSessionId: sessionId,
        turnId: ctx.turnId,
        permissionMode: effectivePermissionMode,
        scopeType: context.scopeType,
        ...(context.scopeLabel ? { scopeLabel: context.scopeLabel } : {}),
        signal,
        systemInstructions: systemPrompt,
        maxSteps: maxIterations,
        depth: 0,
        maxDepth: subagentSettings.maxDepth,
        registry: getSubagentRegistry(sessionId),
        eventBus: getSubagentEventBus(sessionId),
        emit: event => emitTurnEvent(event),
        resolveDefinition: name => resolveAgentDefinition(subagentBridge, name),
        settings: subagentSettings,
        ...(singleSession
          ? {
            interactionScope: {
              sessionId: singleSession.sessionId,
              ...(singleSession.hostId ? { hostId: singleSession.hostId } : {}),
            },
          }
          : {}),
        ...(auditLog ? { audit: auditLog } : {}),
      }));
    }

    // The snapshot is taken after the tool surface is final: the spawn tool
    // is part of the request the model actually sees.
    emitTurnContextSnapshot();

    const contextWindow = resolveContextWindow({
      provider: context.activeProvider,
      modelId: activeModelId,
      defaultContextWindow: DEFAULT_CONTEXT_WINDOW_TOKENS,
    });
    const maxOutputTokens = context.activeProvider.advancedParams?.maxTokens ?? DEFAULT_MAX_OUTPUT_TOKENS;
    const reasoningProviderOptions = applyResponsesApiStatelessStoreOption(
      context.activeProvider,
      buildAgentReasoningProviderOptions(
        context.activeProvider,
        resolveEffectiveAgentReasoningEffort(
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
      toolNames: currentToolNames(),
      openAIChatAssistantFields: Array.from(openAIChatAssistantFieldsByMessage.values()),
    }, providerId);

    const prepareMessagesForStream = (messages: ModelMessage[]): ModelMessage[] => {
      const pruned = prepareAgentMessagesForStream(messages, {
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
      return compactAgentMessages({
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
          emitTurnEvent({
            id: `compaction-start-${Date.now()}`,
            type: 'compaction_start',
            sessionId,
            chatSessionId: sessionId,
            timestamp: Date.now(),
            trigger,
          } as AgentEvent);
        },
        onCompaction: (trace) => {
          emitTurnEvent({
            id: `compaction-${Date.now()}`,
            type: 'compaction',
            trace,
          } as AgentEvent);
          if (options.compressForRequestTooLargeRetry && trace.did413Fallback) {
            console.warn('[huntian-AI] Request content compressed after forced context compaction.');
          }
        },
        reinjection: {
          permissionMode: effectivePermissionMode,
          sessionStateText,
          // The plan store is the source of truth; this line keeps the model
          // aware of it after the transcript was compacted away (spec.md §3).
          planStateText: globalOpsPlanStore.toReinjectionText(sessionId),
          sessionScopeSummary: pendingHandles.length
            ? `Pending tool output handles: ${pendingHandles.map(h => h.id).join(', ')}`
            : undefined,
        },
      });
    };

    const emitContextSnapshot = (messages: ModelMessage[]) => {
      emitTurnEvent({
        id: `context-snapshot-${Date.now()}-${ctx.turnId}`,
        type: 'context_snapshot',
        snapshot: {
          ...buildTurnContextSnapshot(),
          contextWindow,
          estimatedInputTokens: computeTotalInputTokens({
            messages,
            providerId,
            systemPrompt,
            toolNames: currentToolNames(),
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
    // Late answers to parked questions enter as user messages AFTER compaction
    // so they can never be summarized away; then the questions are re-raised
    // non-blocking for this turn (interactions.md §4.6).
    for (const text of globalOpsPlanStore.takeParkedAnswerMessages(sessionId)) {
      messagesForStream = [...messagesForStream, { role: 'user', content: text }];
    }
    reissueParkedQuestions(sessionId, userNotices);
    emitContextSnapshot(messagesForStream);

    const runtimeContext = createInitialAgentRuntimeContext({
      agentKind: context.agentKind,
      delegated: Boolean(context.delegationTag),
      chatSessionId: sessionId,
      turnId: ctx.turnId,
      providerId: context.activeProvider?.providerId,
      modelId: activeModelId,
      permissionMode: context.permissionMode ?? context.globalPermissionMode,
      scopeType: context.scopeType,
      scopeLabel: context.scopeLabel,
      userGoal: extractLatestUserGoal(messagesForStream),
      promptContext: buildTurnContextSnapshot(),
    });

    const endpoint = resolveProviderEndpoint(
      context.activeProvider,
      resolveProviderStyle(context.activeProvider),
      undefined,
    );
    const promptCache = createAgentPromptCache(systemPrompt, model.provider, endpoint);

    const advancedParams = context.activeProvider?.advancedParams;
    const progressGuard = createProgressGuard(toolsBundle);
    const runLoop = (streamMessages: ModelMessage[], streamAssistantMsgId: string) => runPolicyOpsLoop({
        progressGuard,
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
          onEvent: (event) => emitTurnEvent(event),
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
        // Drain queued user notices (plan rejection, late parked answers) into
        // the conversation at the step boundary — ordinary user messages keep
        // the tool_use/tool_result pairing invariant untouched.
        if (userNotices.length > 0) {
          const notices = userNotices.splice(0, userNotices.length);
          stepMessages = [
            ...stepMessages,
            ...notices.map(text => ({ role: 'user' as const, content: text })),
          ];
        }
        emitContextSnapshot(stepMessages);
        return {
          messages: stepMessages,
          runtimeContext: prepared.runtimeContext,
        };
      },
      continuationContext,
      middleware,
      runner: planExec.runner,
      resolveTarget,
      emit: event => emitTurnEvent(event),
      ui: {
        translate: ui.translate,
        addMessageToSession: ui.addMessageToSession,
        updateMessageById: ui.updateMessageById,
      },
    });

    // The loop's outcome is what tells a finished turn from one that ran out
    // of budget, so it is handed to the runtime as the turn proceeds.
    const reportLoopOutcome = (result: { stepLimitReached: boolean; reason: string }) => {
      if (!ctx.outcome) return;
      ctx.outcome.failed = result.reason === 'error';
      ctx.outcome.stepLimitReached = result.stepLimitReached;
    };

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
      reportLoopOutcome(await runLoop(messagesForStream, assistantMsgId));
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
          activeAssistantMsgId = retryAssistantMsgId;
        } else {
          resetAssistantForRetry();
        }
        ctx.toolResultDedup.enableWriteReplay(preservedWriteFingerprints);
        const retryMessages = prepareMessagesForStream((await compactMessages(retryBaseMessages, {
          force: true,
          compressForRequestTooLargeRetry: true,
        })).messages);
        emitContextSnapshot(retryMessages);
        reportLoopOutcome(await runLoop(retryMessages, retryAssistantMsgId));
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
          activeAssistantMsgId = retryAssistantMsgId;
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
        reportLoopOutcome(await runLoop(retryMessages, retryAssistantMsgId));
      } else {
        throw streamErr;
      }
    }
  } catch (err) {
    console.error('[huntian-AI] turn error:', err);
    auditLog?.record(sessionId, {
      kind: 'error',
      turnId: ctx.turnId,
      isError: true,
      message: err instanceof Error ? err.message : String(err),
    });
    if (ctx.outcome) ctx.outcome.failed = !signal.aborted;
    ui.reportStreamError(sessionId, signal, err);
  } finally {
    ui.updateLastMessage(sessionId, msg => msg.statusText ? { ...msg, statusText: '' } : msg);
    ui.setStreamingForScope(sessionId, false);
    context.autoTitleSession(sessionId, context.titleText ?? trimmed);
    // The turn's audit records are durably appended before it counts as over
    // (huntianAgent.md §sessions — the audit is the replayable source).
    await auditLog?.flush(sessionId).catch(() => {});
  }
}

export const policyOpsTurnDriver = new PolicyOpsTurnDriver();
export const POLICY_OPS_DISPLAY_NAME = descriptor.displayName ?? '浑天 huntian-AI';
