import type { ModelMessage } from 'ai';
import type { LanguageModelV4, LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import type { AgentEvent } from '../types';
import type { AIPermissionMode } from '../../types';
import type { AgentToolsBundle } from '../capabilityTools';
import type { InteractionScope } from '../../shared/interaction/types';
import { requestInteraction as defaultRequestInteraction } from '../../shared/interaction/gate';
import { createInitialAgentRuntimeContext } from '../runtimeContext';
import { createAuditMiddleware } from '../middleware/auditMiddleware';
import { createPermissionMiddleware } from '../middleware/permissionMiddleware';
import { createToolResultEvictionMiddleware } from '../middleware/toolResultEvictionMiddleware';
import { createOperatorPermissionEngine } from '../policy/operatorRules';
import type { AuditSink } from '../policy/auditLog';
import { runPolicyOpsLoop } from '../turnDrivers/policyOps/policyOpsLoop';
import { buildToolDeclarations, type PolicyOpsToolsBundle } from '../turnDrivers/policyOps/opsTools';
import { externalToolDeclaration } from '../turnDrivers/policyOps/opsTools/externalTools';
import type { ExternalToolBinding, ExternalToolSnapshot } from '../externalTools/types';
import {
  ASK_USER_TOOL_NAME,
  askUserDeclaration,
  createAskUserTool,
} from '../turnDrivers/policyOps/opsTools/askUserTool';
import {
  DEFAULT_SUBAGENT_MAX_DEPTH,
  DEFAULT_SUBAGENT_SETTINGS,
  MAX_CONCURRENT_SUBAGENTS,
  type SubagentDefinition,
  type SubagentEventBus,
  type SubagentSettings,
  type SubagentSpec,
} from './types';
import { createSubagentEventBus } from './subagentEventBus';

/**
 * The subagent runtime (docs/huntian/spec.md §7).
 *
 * Three invariants drive the design:
 *
 * 1. **Context isolation.** The child owns its message array. Nothing the
 *    child writes reaches the parent's history or the parent's working
 *    memory — only its final answer comes back, as a tool-result.
 * 2. **Narrowing, never widening.** The child's tool set is the parent's
 *    tool set ∩ the resolved capability allowlist. A role definition can
 *    only take tools away.
 * 3. **Its own permission evaluation.** The child runs the same permission
 *    engine as the parent, with the same rules — it never inherits an
 *    approval the parent happened to receive.
 */

/** The tool name a subagent uses to spawn children. */
export const AGENT_SPAWN_TOOL_NAME = 'agent_spawn';

/** Tracks the subagents currently running in one chat session. */
export interface SubagentRegistry {
  readonly chatSessionId: string;
  /** Ids of the subagents currently running. */
  active(): string[];
  /** Reserves a slot; false when the concurrency cap is already reached. */
  acquire(subagentId: string, maxConcurrent: number): boolean;
  release(subagentId: string): void;
}

export function createSubagentRegistry(chatSessionId: string): SubagentRegistry {
  const active = new Set<string>();
  return {
    chatSessionId,
    active: () => [...active],
    acquire(subagentId, maxConcurrent) {
      if (active.size >= Math.max(0, maxConcurrent)) return false;
      active.add(subagentId);
      return true;
    },
    release(subagentId) {
      active.delete(subagentId);
    },
  };
}

export interface SubagentToolRegistration {
  name: string;
  tool: AgentToolsBundle['tools'][string];
  declaration: LanguageModelV4FunctionTool;
}

export interface CreateSubagentBundleOptions {
  parentBundle: PolicyOpsToolsBundle;
  /** The capability ids the child may call. */
  allowedCapabilityIds: readonly string[];
  /** The child's own ask_user — badged and routed to the parent chat. */
  askUserTool: AgentToolsBundle['tools'][string];
  /** Present when the child may spawn children of its own. */
  spawnTool?: SubagentToolRegistration;
}

/**
 * Builds the child's tool surface: the parent's callable tools filtered down
 * to the allowlist, plus the child's own harness tools. The parent's meta
 * tools (todo, equipped-set bookkeeping, the plan gate) stay with the parent
 * — a child must not rewrite the parent's todo list or reset its tools.
 */
export function createSubagentBundle(options: CreateSubagentBundleOptions): PolicyOpsToolsBundle {
  const allowed = new Set(options.allowedCapabilityIds);
  const metaTools: Record<string, AgentToolsBundle['tools'][string]> = {
    [ASK_USER_TOOL_NAME]: options.askUserTool,
  };
  if (options.spawnTool) metaTools[AGENT_SPAWN_TOOL_NAME] = options.spawnTool.tool;

  /**
   * The external tools the child may call.
   *
   * An external tool has no catalog spec; its synthetic capability id
   * (`mcp:<server>.<tool>`) is what a role definition names, so the child
   * never inherits a tool the parent has but the definition does not list.
   */
  const externalBindings = (): ExternalToolBinding[] =>
    options.parentBundle.externalTools().bindings.filter(binding => allowed.has(binding.capabilityId));

  const buildTools = (): Record<string, AgentToolsBundle['tools'][string]> => {
    const active: Record<string, AgentToolsBundle['tools'][string]> = { ...metaTools };
    for (const [toolName, toolEntry] of Object.entries(options.parentBundle.buildTools())) {
      const catalogCapabilityId = options.parentBundle.specByToolName.get(toolName)?.capabilityId;
      if (catalogCapabilityId !== undefined) {
        if (!allowed.has(catalogCapabilityId)) continue;
        active[toolName] = toolEntry;
        continue;
      }
      const external = options.parentBundle.externalBindingFor(toolName);
      // A harness meta tool has neither — those belong to the parent.
      if (!external) continue;
      if (!allowed.has(external.capabilityId)) continue;
      active[toolName] = toolEntry;
    }
    return active;
  };

  const buildDeclarations = (): LanguageModelV4FunctionTool[] => {
    const tools = buildTools();
    const activeSpecs = options.parentBundle.specs.filter(
      spec => allowed.has(spec.capabilityId) && Boolean(tools[spec.toolName]),
    );
    return [
      ...buildToolDeclarations(activeSpecs),
      ...externalBindings()
        .filter(binding => Boolean(tools[binding.name]))
        .map(externalToolDeclaration),
      askUserDeclaration(),
      ...(options.spawnTool ? [options.spawnTool.declaration] : []),
    ];
  };

  const knownToolNames = new Set<string>([
    ...options.parentBundle.specs.map(spec => spec.toolName),
    ...Object.keys(metaTools),
  ]);

  const childExternalSnapshot = (): ExternalToolSnapshot => {
    const bindings = externalBindings();
    const groupIds = new Set(bindings.map(binding => binding.groupId));
    const groups = options.parentBundle
      .externalTools()
      .groups.filter(group => groupIds.has(group.id))
      .map(group => ({
        ...group,
        capabilityIds: group.capabilityIds.filter(capabilityId => allowed.has(capabilityId)),
      }));
    return { groups, bindings };
  };

  return {
    tools: buildTools(),
    toolsContext: options.parentBundle.toolsContext,
    specs: options.parentBundle.specs.filter(spec => allowed.has(spec.capabilityId)),
    specByToolName: new Map(
      options.parentBundle.specs
        .filter(spec => allowed.has(spec.capabilityId))
        .map(spec => [spec.toolName, spec]),
    ),
    declarations: buildDeclarations(),
    equipped: options.parentBundle.equipped,
    buildDeclarations,
    buildTools,
    isKnownTool: (toolName) =>
      knownToolNames.has(toolName)
      || externalBindings().some(binding => binding.name === toolName),
    isToolEquipped: (toolName) => {
      if (metaTools[toolName]) return true;
      const capabilityId = options.parentBundle.specByToolName.get(toolName)?.capabilityId;
      if (capabilityId !== undefined) return allowed.has(capabilityId);
      const external = options.parentBundle.externalBindingFor(toolName);
      if (external) return allowed.has(external.capabilityId);
      return false;
    },
    externalTools: childExternalSnapshot,
    externalBindingFor: (toolName) =>
      externalBindings().find(binding => binding.name === toolName),
    externalToolNameForCapability: (capabilityId) =>
      externalBindings().find(binding => binding.capabilityId === capabilityId)?.name,
    // A child's surface is fixed when it is built: the child's own spawn
    // tool is supplied by the caller, not registered from the inside.
    registerHarnessTool: () => {},
  };
}

/** The child's role header, prepended to the parent's system prompt. */
export function buildSubagentSystemPrompt(
  parentSystemInstructions: string,
  spec: SubagentSpec,
): string {
  return [
    `# Subagent Role: ${spec.name}`,
    '',
    spec.instruction.trim(),
    '',
    'You are running as a subagent of a parent agent. Do the assigned task and',
    'report the outcome. Your final message is the only thing the parent sees —',
    'state the findings, the commands you ran and anything that needs a decision.',
    'Never spawn another agent unless you were given the agent_spawn tool.',
    '',
    '--- Parent agent instructions ---',
    '',
    parentSystemInstructions,
  ].join('\n');
}

/** The child's final answer: the last assistant text it produced. */
export function extractSubagentResult(messages: ModelMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role !== 'assistant') continue;
    const content = message.content;
    if (typeof content === 'string') {
      if (content.trim()) return content.trim();
      continue;
    }
    if (!Array.isArray(content)) continue;
    const text = content
      .filter((part): part is { type: 'text'; text: string } =>
        typeof part === 'object' && part !== null && (part as { type?: string }).type === 'text')
      .map(part => part.text)
      .join('')
      .trim();
    if (text) return text;
  }
  return '';
}

export interface SubagentRunInput {
  /** Pre-allocated id; the caller reserves the concurrency slot with it. */
  subagentId?: string;
  spec: SubagentSpec;
  model: LanguageModelV4;
  modelId: string;
  providerId?: string;
  /** The parent's bundle — the child's tools are carved out of it. */
  parentBundle: PolicyOpsToolsBundle;
  /** The parent's system prompt; the child's role is prepended to it. */
  parentSystemInstructions: string;
  /** The task the parent handed to the child. */
  task: string;
  signal: AbortSignal;
  /** The parent's chat session — the child's interactions route here. */
  chatSessionId: string;
  turnId: string;
  permissionMode: AIPermissionMode;
  scopeType: 'terminal' | 'workspace' | 'global';
  scopeLabel?: string;
  maxSteps: number;
  /** The child's depth (1 = a direct child of the parent agent). */
  depth: number;
  /** The child's own depth ceiling. */
  maxDepth: number;
  registry: SubagentRegistry;
  eventBus: SubagentEventBus;
  /**
   * Raised on the parent's event stream while the child runs, so the user
   * sees the child live instead of only its final report. The parent wires
   * this to its own `emit`; the bus carries the same lifecycle separately.
   */
  onExposed?: (exposure: {
    subagentId: string;
    name: string;
    instruction: string;
    status: 'running' | 'completed' | 'failed';
    result?: string;
  }) => void;
  /** The child's interaction scope (the machine the work is about). */
  interactionScope?: InteractionScope;
  requestInteraction?: typeof defaultRequestInteraction;
  /** Audit sink shared with the parent, so the child's calls stay auditable. */
  audit?: AuditSink;
  /** Supplies the child's own agent_spawn tool when it may spawn children. */
  createSpawnTool?: (args: {
    childBundle: PolicyOpsToolsBundle;
    depth: number;
    maxDepth: number;
  }) => SubagentToolRegistration | undefined;
}

export interface SubagentRunResult {
  subagentId: string;
  name: string;
  ok: boolean;
  /** The text handed back to the parent as the tool-result. */
  result: string;
  steps: number;
}

/**
 * Runs one child agent to completion. The child's messages live in a local
 * array; the parent's history is never touched.
 */
export async function runSubagent(input: SubagentRunInput): Promise<SubagentRunResult> {
  const { spec } = input;
  const subagentId = input.subagentId
    ?? `sub_${Math.random().toString(36).slice(2, 10)}${Date.now().toString(36)}`;

  const askUserTool = createAskUserTool({
    // The child's question surfaces in the PARENT's chat — there is no
    // separate surface for children.
    chatSessionId: input.chatSessionId,
    turnId: input.turnId,
    ...(input.interactionScope ? { scope: input.interactionScope } : {}),
    ...(input.requestInteraction ? { requestInteraction: input.requestInteraction } : {}),
    badge: spec.name,
  });

  const childBundle = createSubagentBundle({
    parentBundle: input.parentBundle,
    allowedCapabilityIds: spec.allowedCapabilityIds,
    askUserTool,
  });

  // The child may spawn children only while it is below its own ceiling. The
  // spawn tool is built against the child's bundle, so the bundle is rebuilt
  // once the tool exists.
  const spawnTool = input.depth < input.maxDepth
    ? input.createSpawnTool?.({
      childBundle,
      depth: input.depth,
      maxDepth: input.maxDepth,
    })
    : undefined;
  const effectiveBundle = spawnTool
    ? createSubagentBundle({
      parentBundle: input.parentBundle,
      allowedCapabilityIds: spec.allowedCapabilityIds,
      askUserTool,
      spawnTool,
    })
    : childBundle;

  input.eventBus.emit({
    type: 'subagent_started',
    subagentId,
    name: spec.name,
    depth: input.depth,
    parentChatSessionId: input.chatSessionId,
  });

  const expose = (
    status: 'running' | 'completed' | 'failed',
    result?: string,
  ): void => {
    if (!spec.exposeToUser) return;
    input.eventBus.emit({
      type: 'subagent_exposed',
      subagentId,
      name: spec.name,
      instruction: spec.instruction,
      status,
      ...(result ? { result } : {}),
    });
    input.onExposed?.({
      subagentId,
      name: spec.name,
      instruction: spec.instruction,
      status,
      ...(result ? { result } : {}),
    });
  };

  expose('running');

  const childEmit = (event: AgentEvent): void => {
    // The child's deltas reach the bus, never the parent's event stream: the
    // parent's working memory must not learn the child's narration.
    if (event.type === 'model_delta' && event.text) {
      input.eventBus.emit({
        type: 'subagent_delta',
        subagentId,
        name: spec.name,
        text: event.text,
      });
    }
    if (event.type === 'error') {
      input.eventBus.emit({
        type: 'subagent_failed',
        subagentId,
        name: spec.name,
        error: event.message,
      });
    }
  };

  const runtimeContext = createInitialAgentRuntimeContext({
    chatSessionId: input.chatSessionId,
    turnId: input.turnId,
    providerId: input.providerId,
    modelId: input.modelId,
    userGoal: spec.instruction,
    permissionMode: input.permissionMode,
    scopeType: input.scopeType,
    ...(input.scopeLabel ? { scopeLabel: input.scopeLabel } : {}),
  });

  const permissionEngine = await createOperatorPermissionEngine();
  const middleware = [
    createPermissionMiddleware({
      // The child's own evaluation: same rules, no plan grants — a child
      // never executes an approved plan step.
      engine: permissionEngine,
      permissionMode: input.permissionMode,
    }),
    createToolResultEvictionMiddleware(),
    ...(input.audit ? [createAuditMiddleware({ audit: input.audit })] : []),
  ];

  try {
    const loop = await runPolicyOpsLoop({
      model: input.model,
      systemInstructions: buildSubagentSystemPrompt(input.parentSystemInstructions, spec),
      toolsBundle: effectiveBundle,
      messages: [{ role: 'user', content: input.task }],
      signal: input.signal,
      maxSteps: input.maxSteps,
      modelId: input.modelId,
      ...(input.providerId ? { providerId: input.providerId } : {}),
      chatSessionId: input.chatSessionId,
      turnId: input.turnId,
      assistantMsgId: `subagent-${subagentId}`,
      permissionMode: input.permissionMode,
      runtimeContext,
      subagentId,
      middleware,
      emit: childEmit,
      ui: {
        // The child's transcript never enters the parent's chat.
        addMessageToSession: () => {},
        updateMessageById: () => {},
      },
    });

    if (loop.reason === 'error') throw new Error('Subagent model stream failed.');
    if (loop.reason === 'aborted') throw new Error('Subagent cancelled.');
    const result = extractSubagentResult(loop.messages);
    const finalText = result || `The subagent "${spec.name}" finished without a report.`;
    input.eventBus.emit({
      type: 'subagent_completed',
      subagentId,
      name: spec.name,
      result: finalText,
      steps: input.maxSteps,
    });
    if (spec.exposeToUser) {
      expose('completed', finalText);
    }
    return {
      subagentId,
      name: spec.name,
      ok: true,
      result: finalText,
      steps: input.maxSteps,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    input.eventBus.emit({
      type: 'subagent_failed',
      subagentId,
      name: spec.name,
      error: message,
    });
    if (spec.exposeToUser) {
      expose('failed', message);
    }
    return {
      subagentId,
      name: spec.name,
      ok: false,
      result: `The subagent "${spec.name}" failed: ${message}`,
      steps: 0,
    };
  }
}

/**
 * Per-chat-session singletons. The registry counts the children running in a
 * chat; the bus carries their lifecycle events to whoever renders them.
 */
const registries = new Map<string, SubagentRegistry>();
const eventBuses = new Map<string, SubagentEventBus>();

export function getSubagentRegistry(chatSessionId: string): SubagentRegistry {
  const existing = registries.get(chatSessionId);
  if (existing) return existing;
  const registry = createSubagentRegistry(chatSessionId);
  registries.set(chatSessionId, registry);
  return registry;
}

export function getSubagentEventBus(chatSessionId: string): SubagentEventBus {
  const existing = eventBuses.get(chatSessionId);
  if (existing) return existing;
  const bus = createSubagentEventBus();
  eventBuses.set(chatSessionId, bus);
  return bus;
}

export function forgetSubagentRuntime(chatSessionId: string): void {
  registries.delete(chatSessionId);
  eventBuses.delete(chatSessionId);
}

export function _resetSubagentRuntimesForTests(): void {
  registries.clear();
  eventBuses.clear();
}

/** The bridge surface the subagent runtime needs; every member is optional. */
export interface SubagentBridge {
  huntianAgentGetSettings?: () => Promise<{
    ok: boolean;
    settings?: HuntianAgentSettings;
    error?: string;
  }>;
  huntianAgentGetAgentDef?: (name: string) => Promise<{
    ok: boolean;
    definition?: HuntianAgentDefinition | null;
    error?: string;
  }>;
}

/**
 * Reads the agent-domain settings that bound subagents. A missing or failing
 * bridge falls back to the compiled-in defaults — the agent must still be
 * able to work when the data home is not mounted yet.
 */
export async function readSubagentSettings(
  bridge: SubagentBridge | undefined,
): Promise<SubagentSettings> {
  try {
    const result = await bridge?.huntianAgentGetSettings?.();
    const subagents = result?.settings?.subagents;
    if (!result?.ok || !subagents) return DEFAULT_SUBAGENT_SETTINGS;
    return {
      maxDepth: Math.min(
        Math.max(1, Math.floor(subagents.maxDepth ?? DEFAULT_SUBAGENT_SETTINGS.maxDepth)),
        DEFAULT_SUBAGENT_SETTINGS.maxDepth,
      ),
      maxConcurrent: Math.min(
        Math.max(1, Math.floor(subagents.maxConcurrent ?? DEFAULT_SUBAGENT_SETTINGS.maxConcurrent)),
        DEFAULT_SUBAGENT_SETTINGS.maxConcurrent,
      ),
    };
  } catch {
    return DEFAULT_SUBAGENT_SETTINGS;
  }
}

/** Resolves a role definition by name; undefined when no such definition exists. */
export async function resolveAgentDefinition(
  bridge: SubagentBridge | undefined,
  name: string,
): Promise<SubagentDefinition | undefined> {
  try {
    const result = await bridge?.huntianAgentGetAgentDef?.(name);
    if (!result?.ok || !result.definition) return undefined;
    const definition = result.definition;
    return {
      name: definition.name,
      description: definition.description,
      tools: [...definition.tools],
      ...(definition.maxDepth !== undefined ? { maxDepth: definition.maxDepth } : {}),
      instruction: definition.instruction,
    };
  } catch {
    return undefined;
  }
}

export { MAX_CONCURRENT_SUBAGENTS, DEFAULT_SUBAGENT_MAX_DEPTH };
