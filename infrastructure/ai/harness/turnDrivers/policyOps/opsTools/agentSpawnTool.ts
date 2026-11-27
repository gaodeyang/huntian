/**
 * `agent_spawn` — the parent agent's child-agent tool (spec.md §7).
 *
 * Harness-local meta tool: it is NOT a catalog capability, so codegen never
 * sees it and no other agent surface gains a spawning tool. The child runs
 * with its own message array and its own tool subset; only its final answer
 * comes back, as this tool's result.
 *
 * Two refusals are hard: a spawn beyond the depth ceiling and a spawn beyond
 * the concurrency cap. Neither is silently downgraded — the model is told why.
 */

import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4, LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import type { AgentEvent } from '../../../types';
import type { AIPermissionMode } from '../../../../types';
import type { AgentToolsBundle } from '../../../capabilityTools';
import type { InteractionScope } from '../../../../shared/interaction/types';
import { requestInteraction as defaultRequestInteraction } from '../../../../shared/interaction/gate';
import type { AuditSink } from '../../../policy/auditLog';
import type { PolicyOpsToolsBundle } from '../opsTools';
import {
  AGENT_SPAWN_TOOL_NAME,
  createSubagentRegistry,
  runSubagent,
  type SubagentRegistry,
  type SubagentToolRegistration,
} from '../../../subagent/subagentRuntime';
import {
  DEFAULT_SUBAGENT_MAX_DEPTH,
  DEFAULT_SUBAGENT_SETTINGS,
  MAX_CONCURRENT_SUBAGENTS,
  type SubagentDefinition,
  type SubagentEventBus,
  type SubagentSettings,
} from '../../../subagent/types';

export { AGENT_SPAWN_TOOL_NAME };

export interface AgentSpawnToolInput {
  /** The role definition to use (`HuntianAgent/agents/<name>.md`). */
  name?: string;
  /** The task the child carries out. */
  task: string;
  /** Ad-hoc role instruction; required when `name` matches no definition. */
  instruction?: string;
  /** The child's step budget. */
  max_steps?: number;
  /** Show the child to the user in the activity panel. */
  expose_to_user?: boolean;
}

const AGENT_SPAWN_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    name: {
      type: 'string',
      description: 'The role definition to use, e.g. "inspector". Omit to spawn an ad-hoc agent with your own instruction.',
    },
    task: {
      type: 'string',
      description: 'What the child must do. State the goal and what to report back.',
    },
    instruction: {
      type: 'string',
      description: 'The role the child plays. Required when no definition name is given.',
    },
    max_steps: {
      type: 'number',
      description: 'How many model steps the child may take. Defaults to the parent budget.',
    },
    expose_to_user: {
      type: 'boolean',
      description: 'Show the child in the activity panel while it works. Defaults to false.',
    },
  },
  required: ['task'],
  additionalProperties: false,
};

const AGENT_SPAWN_DESCRIPTION =
  'Spawn a child agent to work on a self-contained task. The child has its own context and its own tool subset — it never sees this conversation, and you only receive its final report. Use it for parallel investigation or a focused sub-task; do the main work yourself when it needs your context.';

export interface CreateAgentSpawnToolDeps {
  /** The parent's tool bundle — the child's tools are carved out of it. */
  parentBundle: PolicyOpsToolsBundle;
  model: LanguageModelV4;
  modelId: string;
  providerId?: string;
  chatSessionId: string;
  turnId: string;
  permissionMode: AIPermissionMode;
  scopeType: 'terminal' | 'workspace' | 'global';
  scopeLabel?: string;
  signal: AbortSignal;
  /** The parent's system prompt; the child's role is prepended to it. */
  systemInstructions: string;
  /** The parent's own step budget — a child's default. */
  maxSteps: number;
  /** The parent's depth (0 = the top-level agent). */
  depth: number;
  /** The parent's effective depth ceiling. */
  maxDepth: number;
  registry: SubagentRegistry;
  eventBus: SubagentEventBus;
  emit: (event: AgentEvent) => void;
  /** Resolves a role definition by name; undefined when no such definition exists. */
  resolveDefinition: (name: string) => Promise<SubagentDefinition | undefined>;
  settings?: SubagentSettings;
  interactionScope?: InteractionScope;
  requestInteraction?: typeof defaultRequestInteraction;
  audit?: AuditSink;
}

export interface ResolvedSpawnRequest {
  spec: {
    name: string;
    instruction: string;
    allowedCapabilityIds: string[];
    maxSteps: number;
    exposeToUser: boolean;
    maxDepth: number;
  };
  /** Definition entries the parent does not allow. */
  droppedTools: string[];
}

/**
 * Resolves the spawn request into a concrete spec. A definition may only
 * narrow the parent: the effective tool set is the definition's tools ∩ the
 * parent's capabilities, and the effective depth is min(definition, settings).
 */
export function resolveSpawnRequest(
  input: AgentSpawnToolInput,
  deps: {
    parentCapabilityIds: readonly string[];
    settings: SubagentSettings;
    definition?: SubagentDefinition;
    defaultMaxSteps: number;
  },
): ResolvedSpawnRequest {
  const settings = deps.settings ?? DEFAULT_SUBAGENT_SETTINGS;
  const parentCapabilities = new Set(deps.parentCapabilityIds);
  const definition = deps.definition;

  if (definition) {
    const allowed = definition.tools.filter(id => parentCapabilities.has(id));
    const dropped = definition.tools.filter(id => !parentCapabilities.has(id));
    const declaredDepth = definition.maxDepth ?? DEFAULT_SUBAGENT_MAX_DEPTH;
    return {
      spec: {
        name: definition.name,
        instruction: definition.instruction,
        allowedCapabilityIds: allowed,
        maxSteps: input.max_steps ?? deps.defaultMaxSteps,
        exposeToUser: input.expose_to_user === true,
        maxDepth: Math.min(declaredDepth, settings.maxDepth),
      },
      droppedTools: dropped,
    };
  }

  // Ad-hoc spawn: the child inherits the parent's whole tool surface, but it
  // still may not spawn children (depth ceiling 1).
  return {
    spec: {
      name: input.name?.trim() || 'subagent',
      instruction: input.instruction?.trim() || 'You are a focused subagent. Complete the task and report the outcome.',
      allowedCapabilityIds: [...deps.parentCapabilityIds],
      maxSteps: input.max_steps ?? deps.defaultMaxSteps,
      exposeToUser: input.expose_to_user === true,
      maxDepth: Math.min(DEFAULT_SUBAGENT_MAX_DEPTH, settings.maxDepth),
    },
    droppedTools: [],
  };
}

export function createAgentSpawnTool(deps: CreateAgentSpawnToolDeps): SubagentToolRegistration {
  const settings = deps.settings ?? DEFAULT_SUBAGENT_SETTINGS;
  const parentCapabilityIds = deps.parentBundle.specs.map(spec => spec.capabilityId);

  const spawnTool = tool({
    description: AGENT_SPAWN_DESCRIPTION,
    inputSchema: jsonSchema<AgentSpawnToolInput>(AGENT_SPAWN_INPUT_SCHEMA),
    execute: async (input, { toolCallId }) => {
      const task = input.task?.trim();
      if (!task) {
        return 'agent_spawn needs a task. Describe what the child must do.';
      }

      // Depth ceiling: the child would sit one level below the parent.
      if (deps.depth + 1 > deps.maxDepth) {
        return `agent_spawn refused: the subagent depth ceiling (${deps.maxDepth}) is reached. Do the work yourself.`;
      }

      let definition: SubagentDefinition | undefined;
      if (input.name?.trim()) {
        definition = await deps.resolveDefinition(input.name.trim());
        if (!definition) {
          return `agent_spawn refused: no agent definition named "${input.name.trim()}". Use an existing name or give an instruction for an ad-hoc agent.`;
        }
      } else if (!input.instruction?.trim()) {
        return 'agent_spawn needs either a definition name or an instruction describing the child\'s role.';
      }

      const resolved = resolveSpawnRequest(input, {
        parentCapabilityIds,
        settings,
        ...(definition ? { definition } : {}),
        defaultMaxSteps: deps.maxSteps,
      });

      const subagentId = `sub_${toolCallId}`;
      // The compiled-in cap is the hard ceiling: a settings file can lower
      // it, never raise it past `MAX_CONCURRENT_SUBAGENTS`.
      const maxConcurrent = Math.min(settings.maxConcurrent, MAX_CONCURRENT_SUBAGENTS);
      if (!deps.registry.acquire(subagentId, maxConcurrent)) {
        return `agent_spawn refused: ${maxConcurrent} subagents are already running in this chat. Wait for one to finish.`;
      }

      try {
        const result = await runSubagent({
          spec: {
            name: resolved.spec.name,
            instruction: resolved.spec.instruction,
            allowedCapabilityIds: resolved.spec.allowedCapabilityIds,
            maxSteps: resolved.spec.maxSteps,
            exposeToUser: resolved.spec.exposeToUser,
            maxDepth: resolved.spec.maxDepth,
          },
          model: deps.model,
          modelId: deps.modelId,
          ...(deps.providerId ? { providerId: deps.providerId } : {}),
          parentBundle: deps.parentBundle,
          parentSystemInstructions: deps.systemInstructions,
          task,
          signal: deps.signal,
          chatSessionId: deps.chatSessionId,
          turnId: deps.turnId,
          permissionMode: deps.permissionMode,
          scopeType: deps.scopeType,
          ...(deps.scopeLabel ? { scopeLabel: deps.scopeLabel } : {}),
          maxSteps: resolved.spec.maxSteps,
          depth: deps.depth + 1,
          maxDepth: resolved.spec.maxDepth,
          registry: deps.registry,
          eventBus: deps.eventBus,
          // The child's life cycle reaches the parent's stream so the user
          // watches it work; the id is stable, so the activity updates in place.
          onExposed: exposure => {
            deps.emit({
              id: `subagent-exposed-${subagentId}`,
              type: 'subagent_exposed',
              sessionId: deps.chatSessionId,
              chatSessionId: deps.chatSessionId,
              backend: 'policy-ops',
              timestamp: Date.now(),
              turnId: deps.turnId,
              ...exposure,
            });
          },
          ...(deps.interactionScope ? { interactionScope: deps.interactionScope } : {}),
          ...(deps.requestInteraction ? { requestInteraction: deps.requestInteraction } : {}),
          ...(deps.audit ? { audit: deps.audit } : {}),
          createSpawnTool: ({ childBundle, depth, maxDepth }) => createAgentSpawnTool({
            ...deps,
            parentBundle: childBundle,
            depth,
            maxDepth,
          }),
          subagentId,
        });

        const dropped = resolved.droppedTools.length
          ? `\n\nTools dropped because the parent does not allow them: ${resolved.droppedTools.join(', ')}.`
          : '';
        return `${result.result}${dropped}`;
      } finally {
        deps.registry.release(subagentId);
      }
    },
  }) as AgentToolsBundle['tools'][string];

  return { name: AGENT_SPAWN_TOOL_NAME, tool: spawnTool, declaration: agentSpawnDeclaration() };
}

export function agentSpawnDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: AGENT_SPAWN_TOOL_NAME,
    description: AGENT_SPAWN_DESCRIPTION,
    inputSchema: AGENT_SPAWN_INPUT_SCHEMA,
  };
}

export { createSubagentRegistry };
