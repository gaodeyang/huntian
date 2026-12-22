/**
 * Unified agent harness event protocol.
 * The policy-ops loop and external SDK drivers emit the same shapes.
 */

import type {
  InteractionKind,
  InteractionOption,
  InteractionSource,
  InteractionStatus,
} from '../shared/interaction/types';

export type AgentEventType =
  | 'turn_start'
  | 'model_delta'
  | 'reasoning_delta'
  | 'tool_call'
  | 'tool_execution'
  | 'turn_stopping'
  | 'tool_result'
  | 'file_change'
  | 'web_search'
  | 'plan_update'
  | 'approval_requested'
  | 'approval_resolved'
  | 'compaction'
  | 'compaction_start'
  | 'usage'
  | 'performance'
  | 'model_call_start'
  | 'step_end'
  | 'context_snapshot'
  | 'error'
  | 'turn_end'
  | 'interaction_requested'
  | 'interaction_resolved'
  | 'subagent_exposed';

export type AgentBackend = 'policy-ops' | 'external-sdk';

export type ApprovalOutcome = 'approved' | 'denied' | 'timeout';

export type ContextPrepareTrigger = 'pre-turn' | '413-retry' | 'force' | 'step';

export interface AgentEventBase {
  id: string;
  sessionId: string;
  chatSessionId?: string;
  backend: AgentBackend;
  timestamp: number;
  turnId?: string;
}

export interface TurnStartEvent extends AgentEventBase {
  type: 'turn_start';
  backendLabel?: string;
}

export interface ContextSnapshotEvent extends AgentEventBase {
  type: 'context_snapshot';
  snapshot: import('./promptContextSnapshot').PromptContextSnapshot;
}

export interface ModelDeltaEvent extends AgentEventBase {
  type: 'model_delta';
  text: string;
}

export interface ReasoningDeltaEvent extends AgentEventBase {
  type: 'reasoning_delta';
  text: string;
}

export interface ToolCallEvent extends AgentEventBase {
  type: 'tool_call';
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ToolResultEvent extends AgentEventBase {
  type: 'tool_result';
  toolCallId: string;
  toolName?: string;
  result: string;
  isError?: boolean;
  /** Catalog invocation only; excludes the permission gate. Absent if not executed. */
  executionMs?: number;
}

export interface FileChangeEvent extends AgentEventBase {
  type: 'file_change';
  itemId: string;
  status: 'completed' | 'failed';
  changes: Array<{ path: string; kind: 'add' | 'delete' | 'update' }>;
}

export interface WebSearchEvent extends AgentEventBase {
  type: 'web_search';
  itemId: string;
  query: string;
  status: 'running' | 'completed';
}

export interface PlanUpdateEvent extends AgentEventBase {
  type: 'plan_update';
  itemId: string;
  planId?: string;
  status: 'running' | 'completed' | 'failed' | 'stopped';
  /**
   * Flat checklist view plus optional plan-step identity
   * so the policy-ops UI can render per-step status and dependencies
   * (spec.md §1.3). Additive — the 19-variant union is untouched.
   */
  items: Array<{
    text: string;
    completed: boolean;
    id?: string;
    status?: 'pending' | 'approved' | 'rejected' | 'running' | 'done' | 'failed' | 'skipped';
    dependsOn?: string[];
  }>;
}

export interface ApprovalRequestedEvent extends AgentEventBase {
  type: 'approval_requested';
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
}

export interface ApprovalResolvedEvent extends AgentEventBase {
  type: 'approval_resolved';
  toolCallId: string;
  toolName: string;
  outcome: ApprovalOutcome;
  persistedGrantId?: string;
}

export type TokenEstimatorKind = 'chars-div-4' | 'openai-heuristic' | 'anthropic-heuristic' | 'google-heuristic';

export interface CompactionTrace {
  trigger: ContextPrepareTrigger;
  estimatedTokensBefore: number;
  estimatedTokensAfter: number;
  messagesBefore: number;
  messagesAfter: number;
  compressedMessageCount: number;
  retainedTailCount: number;
  summaryLength?: number;
  didTypedCompression: boolean;
  didLlmSummarize: boolean;
  did413Fallback: boolean;
  estimatorKind?: TokenEstimatorKind;
  archiveHandleId?: string;
  artifactHandleId?: string;
  archiveChars?: number;
  twoPassCacheHit?: boolean;
  twoPassPrefixMessages?: number;
}

export interface CompactionEvent extends AgentEventBase {
  type: 'compaction';
  trace: CompactionTrace;
}

export interface CompactionStartEvent extends AgentEventBase {
  type: 'compaction_start';
  trigger: ContextPrepareTrigger;
}

export interface ErrorEvent extends AgentEventBase {
  type: 'error';
  message: string;
  code?: string;
  recoverable?: boolean;
}

export interface UsageEvent extends AgentEventBase {
  type: 'usage';
  promptTokens: number;
  cachedPromptTokens?: number;
  completionTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  estimated?: boolean;
}

export interface PerformanceEvent extends AgentEventBase {
  type: 'performance';
  responseTimeMs?: number;
  timeToFirstOutputMs?: number;
  outputTokensPerSecond?: number;
}

export interface ModelCallStartEvent extends AgentEventBase {
  type: 'model_call_start';
  callId: string;
  modelId: string;
  providerId?: string;
}

export interface StepEndEvent extends AgentEventBase {
  type: 'step_end';
  callId: string;
  stepNumber: number;
  /** Time from model dispatch until its stream closes, before local tools run. */
  modelMs?: number;
  modelId?: string;
  finishReason?: string;
  promptTokens: number;
  cachedPromptTokens?: number;
  completionTokens: number;
  totalTokens: number;
}

export interface TurnEndEvent extends AgentEventBase {
  type: 'turn_end';
  reason?: 'completed' | 'aborted' | 'error';
}

/**
 * Generic interaction protocol events (docs/huntian/interactions.md §2.3).
 * Appended to the union — `approval_requested` / `approval_resolved` stay
 * for the confirm path so existing consumers keep working unchanged.
 */
export interface InteractionRequestedEvent extends AgentEventBase {
  type: 'interaction_requested';
  interactionId: string;
  kind: InteractionKind;
  source: InteractionSource;
  title: string;
  options?: InteractionOption[];
  toolCallId?: string;
}

export interface InteractionResolvedEvent extends AgentEventBase {
  type: 'interaction_resolved';
  interactionId: string;
  kind: InteractionKind;
  status: InteractionStatus;
  /** Elapsed user response time, including time the panel was unmounted. */
  waitMs?: number;
  toolCallId?: string;
}

/**
 * A child agent run became visible to the user (spec.md §7). The child's own
 * messages never enter the parent's history — this event is how the user
 * learns that the work happened at all.
 */
export interface SubagentExposedEvent extends AgentEventBase {
  type: 'subagent_exposed';
  subagentId: string;
  name: string;
  instruction: string;
  status: 'running' | 'completed' | 'failed';
  /** The child's final answer; present once it completed. */
  result?: string;
}

export type AgentEvent =
  | TurnStartEvent
  | ContextSnapshotEvent
  | ModelDeltaEvent
  | ReasoningDeltaEvent
  | ToolCallEvent
  | (AgentEventBase & { type: 'tool_execution'; phase: 'start' | 'end'; toolCallId: string; toolName: string; hostId?: string })
  | (AgentEventBase & { type: 'turn_stopping' })
  | ToolResultEvent
  | FileChangeEvent
  | WebSearchEvent
  | PlanUpdateEvent
  | ApprovalRequestedEvent
  | ApprovalResolvedEvent
  | CompactionEvent
  | CompactionStartEvent
  | UsageEvent
  | PerformanceEvent
  | ModelCallStartEvent
  | StepEndEvent
  | ErrorEvent
  | TurnEndEvent
  | InteractionRequestedEvent
  | InteractionResolvedEvent
  | SubagentExposedEvent;

export type AgentEventListener = (event: AgentEvent) => void;

export interface ContextPrepareResult {
  messages: import('ai').ModelMessage[];
  didAdjust: boolean;
  trace?: CompactionTrace;
}

export interface ExternalBridgeHistoryMessage {
  role: 'user' | 'assistant';
  content: string;
}
