import type { ModelMessage } from 'ai';
import type { LanguageModelV4ToolResultOutput } from '@ai-sdk/provider';

import type { AIPermissionMode } from '../../types';
import type { PermissionMode, PlanGrantKey } from '../policy/permissionEngine';
import type { FlatUsage } from '../turnDrivers/policyOps/modelAdapter';

/**
 * Middleware hook contracts for the self-written loop (docs/huntian/arch.md
 * — "The middleware chain"). AgentScope's onion model with four hooks:
 *
 * - `onSystemPrompt`  — pipeline, registration order (left → right).
 * - `onReasoning`     — onion outside → inside (reverse registration order).
 * - `onReasoningAfter`— onion inside → outside (registration order).
 * - `onActing`        — wraps each tool call; may short-circuit with a
 *   synthetic result (AgentScope's DENIED pattern). The LOOP writes the
 *   synthetic tool-result back into the message history — middleware only
 *   decides, which is what keeps tool_use/tool_result pairing intact.
 */

export interface ReasoningContext {
  stepNumber: number;
  messages: ModelMessage[];
  modelId?: string;
  providerId?: string;
  chatSessionId: string;
  turnId: string;
  abortSignal: AbortSignal;
}

/** A veto ends the turn without a model call; the loop renders `text`. */
export type ReasoningBeforeResult =
  | { messages: ModelMessage[] }
  | { veto: { text: string } };

export interface ReasoningAfterContext {
  stepNumber: number;
  /** Messages including the assistant message just produced. */
  messages: ModelMessage[];
  assistantMessage?: ModelMessage;
  usage?: FlatUsage;
  finishReason?: string;
  chatSessionId: string;
  turnId: string;
}

export type ReasoningAfterResult = { assistantMessage: ModelMessage };

export interface ActingCall {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  capabilityId: string;
  policy?: { write?: boolean; bypassesApproval?: boolean; bypassesObserverBlock?: boolean };
  /** Plugin/MCP-contributed tools are external (conservative default self-check). */
  external?: boolean;
  target?: { sessionId?: string; hostId?: string; hostname?: string };
  /** Present while executing an approved plan step (Phase 5). */
  plan?: PlanGrantKey;
}

export interface ActingContext {
  call: ActingCall;
  stepNumber: number;
  /** Conversation messages at the time of the call (tool executors receive these). */
  stepMessages: ModelMessage[];
  chatSessionId: string;
  turnId: string;
  abortSignal: AbortSignal;
  permissionMode: AIPermissionMode | PermissionMode;
  /** Set when the call runs inside a subagent (spec.md §7). */
  subagentId?: string;
}

/** The normalized tool-result the loop writes into the role:'tool' message. */
export interface ActingOutcome {
  /** Captured inside the permission gate, never inferred from total turn duration. */
  executionMs?: number;
  output: LanguageModelV4ToolResultOutput;
  isError: boolean;
  preview: string;
}

export type ActingNext = () => Promise<ActingOutcome>;

type MaybePromise<T> = T | Promise<T>;

export interface MiddlewareBase {
  readonly name: string;
  onReasoning?(ctx: ReasoningContext): MaybePromise<ReasoningBeforeResult | void>;
  onReasoningAfter?(ctx: ReasoningAfterContext): MaybePromise<ReasoningAfterResult | void>;
  onActing?(ctx: ActingContext, next: ActingNext): Promise<ActingOutcome>;
  onSystemPrompt?(prompt: string): MaybePromise<string>;
}
