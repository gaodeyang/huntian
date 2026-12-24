/**
 * Generic interaction protocol wire types (docs/huntian/interactions.md §2).
 *
 * One registry replaces three ad-hoc mechanisms (approvalGate,
 * codexAppServerInteractions, codebuddyElicitations). An option's `value` is
 * the stable machine value — display labels are never parsed back. The Codex
 * path is the legacy exception; its adapter translates label <-> value at the
 * boundary (§8.3).
 */

import type { AgentBackend } from '../../harness/types';

/**
 * Codex-compatible question shape. Structurally compatible with
 * `CodexUserInputQuestion` (relaxed to optional fields so the external type
 * assigns without casts).
 */
export interface InteractionQuestion {
  id: string;
  header?: string;
  question: string;
  isOther?: boolean;
  /** Answer is masked before it becomes model-bound (gate §3.6). */
  isSecret?: boolean;
  options?: Array<{ label: string; description?: string }> | null;
}

export type InteractionKind = 'confirm' | 'select' | 'multiselect' | 'form' | 'plan-approval' | 'a2ui';

/**
 * Who raised the interaction.
 *
 * `fleet-panel` is the fleet panel's own card: it is raised by the panel, not
 * by a chat turn, and the chat's transcript renders the `huntian` source only —
 * so a panel approval never appears in a chat it has nothing to do with.
 */
export type InteractionSource =
  | 'huntian'
  | 'fleet-panel'
  | 'codex-app-server'
  | 'codebuddy'
  | 'mcp'
  | 'sdk';

/**
 * `turn` — dropped when the turn ends (gate pending map only).
 * `session` — survives compaction via the plan store.
 * `durable` — survives app restart via the deferred-question store.
 */
export type InteractionPersistence = 'turn' | 'session' | 'durable';

export interface InteractionOption {
  /** Stable machine value, not a display label. */
  value: string;
  label: string;
  description?: string;
  /** Rendered greyed out with its description as the reason. */
  disabled?: boolean;
}

/**
 * The frozen invocation rendered by the plan-approval card — the user
 * approves what will actually run, not a title that paraphrases it.
 * An edit re-freezes and re-hashes the invocation (spec.md §3.1).
 */
export interface PlanStepInvocationView {
  capabilityId: string;
  args?: Record<string, unknown>;
}

/** The gate a rollout must pass before the next batch is released. */
export interface PlanHealthCheckView {
  kind: 'exit-code' | 'command' | 'ask';
  command?: string;
}

/**
 * How a step spreads over its hosts. The card renders `summary` — the harness
 * computes it from the same batch planner the scheduler uses, so what the user
 * reads is literally the layout that will run.
 */
export interface PlanStepRolloutView {
  strategy: 'all' | 'batch';
  batchSize?: number;
  canaryHosts?: string[];
  healthCheck?: PlanHealthCheckView;
  onFailure: 'pause' | 'rollback' | 'continue';
  summary?: string;
}

/**
 * The restore pair rendered by the plan-approval card.
 *
 * The card shows it because the card is where the user approves what will be
 * written to the machines: the backup runs before the change, the restore
 * runs when the change failed.
 */
export interface PlanStepRestoreView {
  backupCommand: string;
  /** Empty means "the backup runs, but nothing is undone automatically". */
  restoreCommand: string;
}

/**
 * The expectation an agent step hands over, as the operator reads it.
 *
 * A command step shows the command it will run. An agent step has no command:
 * it shows what the machine is expected to look like, and the agent works out
 * how to get there. The lines are the operator's own requirements, one per
 * line, and they are what the approval covers.
 */
export interface PlanStepAgentView {
  kind: 'architecture';
  unitId: string;
  unitName: string;
  role: string;
  requirements: string[];
}

export interface PlanStepView {
  verifyAfter?: string;
  id: string;
  title: string;
  detail?: string;
  hosts?: string[];
  /** Display names keyed by host id, for hosts a group expansion resolved. */
  hostLabels?: Record<string, string>;
  /** Vault group the hosts were resolved from, when the step named one. */
  group?: string;
  capabilityId?: string;
  dependsOn?: string[];
  invocation?: PlanStepInvocationView;
  rollout?: PlanStepRolloutView;
  restore?: PlanStepRestoreView;
  /** Present when the agent does the work rather than a command. */
  agent?: PlanStepAgentView;
}

/** The machine the question is about — same scope key the memory store uses. */
export interface InteractionScope {
  sessionId?: string;
  hostId?: string;
  serverIp?: string;
}

export interface PlanRevision {
  version: number;
  at: number;
  reason: string;
  completed: string[];
  changes: Array<{ stepId: string; before: string; after: string }>;
}

export interface InteractionRequest {
  /** Unique across the app. */
  interactionId: string;
  kind: InteractionKind;
  source: InteractionSource;
  /** Trace-backend override; defaults to the source-derived mapping. */
  backend?: AgentBackend;
  /** Decides which chat the card appears in. */
  chatSessionId: string;
  /** App session — decides which window. */
  sessionId?: string;
  turnId?: string;
  /** Set when the interaction answers a model tool call (ask_user). */
  toolCallId?: string;
  toolName?: string;
  title: string;
  description?: string;
  /** Names the subagent that asked (spec.md §7) — children have no own surface. */
  badge?: string;
  /** Why the agent is asking — shown to the user verbatim. */
  why?: string;
  options?: InteractionOption[];
  /** Select / multiselect: offer a free-text "other" choice alongside options. */
  allowOther?: boolean;
  /** JSON Schema for `form` kind (domain/interactionForm engine). */
  schema?: Record<string, unknown>;
  /**
   * A2UI payload for `a2ui` kind — the official v1.0 component table plus an
   * optional dataModel, already budget-checked and validated through the
   * official @a2ui processor before the card is raised.
   */
  surface?: { components?: unknown; dataModel?: unknown };
  /** Codex-compatible question shape, for `source: 'codex-app-server'`. */
  questions?: InteractionQuestion[];
  /** Plan approval payload, for `plan-approval` kind. */
  planId?: string;
  steps?: PlanStepView[];
  revision?: PlanRevision;
  scope?: InteractionScope;
  persistence: InteractionPersistence;
  /** Idle window; the hard deadline is min(3x idle, 30 min) from creation. */
  timeoutMs?: number;
  /** Value used when the interaction times out. */
  autoResolution?: { value?: unknown; status: 'timeout' };
  /** Whether the user may defer instead of answering. */
  allowDefer?: boolean;
  metadata?: Record<string, unknown>;
}

export type InteractionStatus = 'answered' | 'skipped' | 'deferred' | 'cancelled' | 'timeout';

export type StepDecision = 'approved' | 'rejected' | 'edited';

export interface InteractionAnswer {
  interactionId: string;
  status: InteractionStatus;
  /** Primary value for select / multiselect / form. */
  value?: unknown;
  /** Codex-compatible shape: `Record<questionId, { answers: string[] }>`. */
  answers?: Record<string, { answers: string[] }>;
  /** Plan approval: per-step decisions. */
  decisions?: Record<string, StepDecision>;
  /** Plan approval: patches the user applied to a step. */
  edits?: Record<string, Partial<PlanStepView>>;
  /** Free-text note the user typed alongside the choice. */
  note?: string;
  answeredAt: number;
  /** Latency from request creation to answer, for audit. */
  latencyMs?: number;
}
