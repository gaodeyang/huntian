/**
 * Subagents (docs/huntian/spec.md §7).
 *
 * A subagent is a child model run with its own message array, its own tool
 * subset and its own permission evaluation. Its answer comes back to the
 * parent as a tool-result — the child's messages never enter the parent's
 * history, so a chatty child cannot dilute the parent's context.
 *
 * Role definitions live in `HuntianAgent/agents/<name>.md` and may only ever
 * *narrow* the parent: effective tools = definition ∩ parent caps, effective
 * depth = min(definition, settings ceiling).
 */

export interface SubagentSpec {
  name: string;
  instruction: string;
  allowedCapabilityIds: readonly string[];
  maxSteps?: number;
  exposeToUser?: boolean;
  /** Spawn depth ceiling; default 1 — a subagent does not spawn subagents. */
  maxDepth?: number;
}

/** Global cap on concurrent subagents per chat session. */
export const MAX_CONCURRENT_SUBAGENTS = 3;

/** A depth-1 subagent does not spawn subagents. */
export const DEFAULT_SUBAGENT_MAX_DEPTH = 1;

/** The hard ceiling the settings file may impose; a definition cannot raise it. */
export const HARD_SUBAGENT_MAX_DEPTH = 2;

export type SubagentEvent =
  | {
      type: 'subagent_started';
      subagentId: string;
      name: string;
      depth: number;
      parentChatSessionId: string;
    }
  | {
      type: 'subagent_exposed';
      subagentId: string;
      name: string;
      instruction: string;
      status: 'running' | 'completed' | 'failed';
      /** The child's report; present once it finished. */
      result?: string;
    }
  | {
      type: 'subagent_delta';
      subagentId: string;
      name: string;
      text: string;
    }
  | {
      type: 'subagent_completed';
      subagentId: string;
      name: string;
      result: string;
      steps: number;
    }
  | {
      type: 'subagent_failed';
      subagentId: string;
      name: string;
      error: string;
    };

export interface SubagentEventBus {
  on(handler: (event: SubagentEvent) => void): () => void;
  emit(event: SubagentEvent): void;
}

/** A parsed role definition (`HuntianAgent/agents/<name>.md`). */
export interface SubagentDefinition {
  name: string;
  description: string;
  /** Capability ids the definition asks for. */
  tools: string[];
  maxDepth?: number;
  /** The markdown body — the role the child plays. */
  instruction: string;
}

/**
 * The narrow-only resolution of a definition against the parent's caps.
 * "Definitions propose, the engine disposes."
 */
export interface ResolvedSubagentDefinition {
  definition: SubagentDefinition;
  /** definition.tools ∩ parent caps — never wider than the parent. */
  allowedCapabilityIds: string[];
  /** Effective depth ceiling: min(definition.maxDepth, settings ceiling). */
  maxDepth: number;
  /** Definition entries the parent does not allow. */
  droppedTools: string[];
  /** Definition entries that match no known capability. */
  unknownTools: string[];
}

/** The agent-domain settings that bound subagents (spec.md §7). */
export interface SubagentSettings {
  maxDepth: number;
  maxConcurrent: number;
}

export const DEFAULT_SUBAGENT_SETTINGS: SubagentSettings = {
  maxDepth: HARD_SUBAGENT_MAX_DEPTH,
  maxConcurrent: MAX_CONCURRENT_SUBAGENTS,
};
