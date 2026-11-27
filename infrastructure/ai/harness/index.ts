export type {
  AgentBackend,
  AgentEvent,
  AgentEventListener,
  AgentEventType,
  ApprovalOutcome,
  CompactionEvent,
  CompactionTrace,
  ContextPrepareResult,
  ContextPrepareTrigger,
  ExternalBridgeHistoryMessage,
  TokenEstimatorKind,
  UsageEvent,
  PerformanceEvent,
  ModelCallStartEvent,
  StepEndEvent,
} from './types';
export type {
  TurnSteerFailureReason,
  TurnSteerInput,
  TurnSteerResult,
} from './turnDrivers/types';

export { TraceStore, globalTraceStore } from './traceStore';
export type { TraceExport } from './traceStore';

export { stopAgentTurn, clearChatSessionCancelled } from './agentStop';
export type { AgentStopBridge, StopAgentTurnParams, StopAgentTurnReason } from './agentStop';

export { AgentRuntime } from './agentRuntime';
export { globalAgentRuntime, getAgentRuntime } from './globalAgentRuntime';

export {
  estimateModelMessagesTokens,
  estimateModelMessagesTokensWithKind,
  estimateTextTokens,
  estimateUnknownTokens,
} from './tokenEstimator';
export type { EstimateModelMessagesTokensInput, EstimateModelMessagesTokensResult } from './tokenEstimator';

export { ToolOutputStore, globalToolOutputStore } from './toolOutputStore';
export type {
  ToolOutputHandle,
  StoreToolOutputInput,
  ReadToolOutputInput,
  ToolOutputReadResult,
  ToolOutputPersistence,
  ToolOutputStoreOptions,
} from './toolOutputStore';

export { ToolResultDedup, hashScopeKey, previewToolResult } from './toolResultDedup';
export type { ToolResultDedupEntry } from './toolResultDedup';

export { cattyTurnDriver } from './turnDrivers/cattyTurnDriver';
export { policyOpsTurnDriver } from './turnDrivers/policyOps/policyOpsTurnDriver';
export { externalSdkTurnDriver } from './turnDrivers/externalSdkTurnDriver';
export type {
  TurnInput,
  TurnResult,
  TurnDriver,
  TurnDriverContext,
  TurnUiCallbacks,
  CattyTurnInput,
  PolicyOpsTurnInput,
  PolicyOpsTurnContext,
  ExternalTurnInput,
} from './turnDrivers/types';

export {
  getBackendDescriptor,
  getDescriptorForAgentId,
  isBuiltinAgentId,
  getBuiltinAgentIds,
  getBuiltinAgents,
} from './backendRegistry';
export type { BackendDescriptor } from './backendRegistry';

export {
  prepareTurnContext,
  prepareStepContext,
  buildExternalBridgeContext,
  extractLatestUserGoal,
} from './contextManager';
export type { PrepareTurnContextInput, PostCompactReinjection } from './contextManager';

export {
  computeCompactionThreshold,
  computeTotalInputTokens,
  shouldCompactByBudget,
  DEFAULT_MAX_OUTPUT_TOKENS,
} from './contextBudget';

export { SessionStateStore, globalSessionStateStore } from './sessionState';
export type { AgentSessionState } from './sessionState';

export { repairToolMessageIntegrity } from './toolMessageIntegrity';
export { redactSecretsForModel } from './modelSecretRedaction';
export { buildPromptContextSnapshot } from './promptContextSnapshot';
export type { PromptContextSnapshot } from './promptContextSnapshot';

export { pruneStaleToolContext } from './staleContextPruner';
export { pruneUntilFitsCompaction } from './compactionPruner';

export { CATTY_COMPACTION_STATUS_KEYS } from './compactionStatusKeys';

export { buildExternalBridgeContextMessages } from './externalBridgeContext';

export {
  fitTerminalExecuteResultForModel,
  MAX_LIVE_TERMINAL_STDOUT_CHARS,
  MAX_LIVE_TERMINAL_STDERR_CHARS,
} from './terminalCompression';
export type { TerminalExecuteResult, TerminalOutputHandle } from './terminalCompression';

export {
  encodeSdkSessionIdentity,
  parseSdkSessionIdentity,
  SDK_SESSION_ID_PREFIX,
} from './sdkSessionIdentity';
export type { SdkSessionIdentityPayload } from './sdkSessionIdentity';

export {
  mapCattyStreamChunkToAgentEvents,
  mapSdkStreamEventToAgentEvents,
  createHarnessEventSink,
} from './agentEventAdapter';
export type { StreamEventContext } from './agentEventAdapter';

export {
  compactAgentMessages,
  prepareAgentMessagesForStream,
} from './messageRuntime';
export type { CompactAgentMessagesInput, CompactAgentMessagesResult } from './messageRuntime';

export { createAgentToolsFromCatalog } from './capabilityTools';
export type { AgentToolsBundle } from './capabilityTools';

export {
  createInitialAgentRuntimeContext,
  agentRuntimeContextSchema,
  agentToolContextSchema,
} from './runtimeContext';
export type { AgentRuntimeContext, AgentToolContext } from './runtimeContext';

export { buildAgentStreamTimeouts, buildAgentCompactionTimeout } from './streamTimeouts';
export { buildCattyToolApproval } from './cattyToolApproval';

export {
  PermissionGrantStore,
  buildGrantFromApproval,
  createPermissionGrantId,
  getActivePermissionGrants,
  matchPermissionGrant,
  patternMatches,
  resolveCapabilityId,
  sanitizePermissionGrants,
  setActivePermissionGrants,
} from './permissionGrants';
export type { PermissionGrantMatchContext, PermissionGrantRule } from './permissionGrants';
