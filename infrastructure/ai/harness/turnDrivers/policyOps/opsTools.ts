import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';
import type { WebSearchConfig, AIPermissionMode } from '../../../types';
import type { ExecutorContext, HuntianBridge } from '../../../agentBridge';
import type { AgentKind } from '../../../agentKinds';
import {
  createAgentToolsFromCatalog,
  type AgentToolSpec,
  type AgentToolsBundle,
  type FieldShape,
} from '../../capabilityTools';
import type { ToolOutputStore } from '../../toolOutputStore';
import type { ToolResultDedup } from '../../toolResultDedup';
import type { InteractionScope } from '../../../shared/interaction/types';
import {
  ASK_USER_TOOL_NAME,
  askUserDeclaration,
  createAskUserTool,
} from './opsTools/askUserTool';
import {
  PLAN_PROPOSE_TOOL_NAME,
  PLAN_RESUME_TOOL_NAME,
  planProposeDeclaration,
  planResumeDeclaration,
  createPlanProposeTool,
  createPlanResumeTool,
  type PlanExecutionDeps,
} from './opsTools/planTools';
import {
  LIST_EQUIPPED_TOOLS_NAME,
  RESET_EQUIPPED_TOOLS_NAME,
  createListEquippedToolsTool,
  createResetEquippedToolsTool,
  listEquippedToolsDeclaration,
  resetEquippedToolsDeclaration,
} from './opsTools/metaTools';
import {
  TODO_READ_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  createTodoReadTool,
  createTodoWriteTool,
  todoReadDeclaration,
  todoWriteDeclaration,
} from './opsTools/todoTools';
import {
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_UPDATE_TOOL_NAME,
  SKILL_PROPOSE_TOOL_NAME,
  createMemoryProposeTool,
  createMemoryRecallTool,
  createMemoryUpdateTool,
  createSkillProposeTool,
  memoryProposeDeclaration,
  memoryRecallDeclaration,
  memoryUpdateDeclaration,
  skillProposeDeclaration,
  type CreateMemoryToolsDeps,
} from '../../memory/memoryTools';
import {
  getEquippedToolsController,
  isCapabilityAvailable,
  type EquippedToolsController,
} from './opsTools/toolGroups';
import {
  createExternalToolEntry,
  externalToolDeclaration,
} from './opsTools/externalTools';
import {
  EMPTY_EXTERNAL_TOOL_SNAPSHOT,
  type ExternalToolBinding,
  type ExternalToolSnapshot,
} from '../../externalTools/types';

export type PolicyOpsToolSpec = AgentToolSpec;

export interface PolicyOpsToolsBundle extends AgentToolsBundle {
  specs: PolicyOpsToolSpec[];
  specByToolName: Map<string, PolicyOpsToolSpec>;
  /** Provider-layer tool declarations for LanguageModelV4CallOptions.tools. */
  declarations: LanguageModelV4FunctionTool[];
  /** The mutable equipped set behind the declarations (spec.md §6). */
  equipped: EquippedToolsController;
  /**
   * Rebuilds the provider-layer declarations from the CURRENT equipped set.
   * The set is mutable mid-turn (`reset_equipped_tools`), so the loop calls
   * this before every step instead of reusing a static list.
   */
  buildDeclarations(): LanguageModelV4FunctionTool[];
  /** The callable tool map for the CURRENT equipped set. */
  buildTools(): Record<string, AgentToolsBundle['tools'][string]>;
  /** The tool exists (catalog capability or harness meta tool). */
  isKnownTool(toolName: string): boolean;
  /** The tool is callable right now. */
  isToolEquipped(toolName: string): boolean;
  /**
   * The live external tool pool (spec.md §8): MCP servers and plugin
   * contributions. Read on every step, because a provider may register or
   * drop a server mid-session.
   */
  externalTools(): ExternalToolSnapshot;
  /** The external binding behind a tool name, if it is one. */
  externalBindingFor(toolName: string): ExternalToolBinding | undefined;
  /**
   * The model-visible tool name behind an external capability id. A plan
   * step freezes a capability id, so the replay path needs the inverse of
   * `externalBindingFor`.
   */
  externalToolNameForCapability(capabilityId: string): string | undefined;
  /**
   * Registers a harness-local tool after construction. The model instance is
   * created after the bundle (the spawn tool needs it), so tools that depend
   * on it join the surface late.
   */
  registerHarnessTool(registration: HarnessToolRegistration): void;
}

export interface HarnessToolRegistration {
  name: string;
  tool: AgentToolsBundle['tools'][string];
  declaration: LanguageModelV4FunctionTool;
}

/**
 * The catalog input shape domain is closed (string/number fields only — the
 * codegen surface is frozen for the policy-ops agent), so a direct mapping is
 * faithful and keeps declaration building synchronous.
 */
export function inputShapeToJsonSchema(shape: Record<string, FieldShape>): JSONSchema7 {
  const properties: Record<string, JSONSchema7> = {};
  const required: string[] = [];
  for (const [name, field] of Object.entries(shape)) {
    properties[name] = {
      type: field.type === 'number' ? 'number' : 'string',
      ...(field.description ? { description: field.description } : {}),
    };
    if (!field.optional) required.push(name);
  }
  return {
    type: 'object',
    properties,
    ...(required.length ? { required } : {}),
    additionalProperties: false,
  };
}

export function buildToolDeclarations(specs: PolicyOpsToolSpec[]): LanguageModelV4FunctionTool[] {
  return specs.map(spec => ({
    type: 'function' as const,
    name: spec.toolName,
    ...(spec.description ? { description: spec.description } : {}),
    inputSchema: inputShapeToJsonSchema(spec.inputShape),
  }));
}

export interface CreatePolicyOpsToolsInput {
  bridge: HuntianBridge;
  getExecutorContext: () => ExecutorContext;
  commandBlocklist?: string[];
  permissionMode: AIPermissionMode;
  webSearchConfig?: WebSearchConfig;
  chatSessionId?: string;
  toolOutputStore?: ToolOutputStore;
  toolResultDedup?: ToolResultDedup;
  agentKind?: AgentKind;
  allowedCapabilityIds?: readonly string[];
  /** ask_user wiring: the turn the question belongs to and the machine it is about. */
  turnId?: string;
  interactionScope?: InteractionScope;
  requestInteraction?: Parameters<typeof createAskUserTool>[0]['requestInteraction'];
  /**
   * plan_propose wiring: present equips the plan-first gate. The runner is
   * resolved lazily (getRunner) because it is built from this very bundle.
   */
  planExecution?: PlanExecutionDeps;
  /**
   * The equipped-tool set (spec.md §6). Defaults to the per-session
   * controller, so a `reset_equipped_tools` call survives the turn it
   * happened in.
   */
  equipped?: EquippedToolsController;
  /**
   * The live external tool pool (spec.md §8). Defaults to an empty pool, so
   * a session with no MCP server and no plugin tools behaves exactly as
   * before.
   */
  externalTools?: () => ExternalToolSnapshot;
  /** todo_write / todo_read persistence seam; defaults to the session store. */
  todoPersistence?: Parameters<typeof createTodoWriteTool>[0]['persistence'];
  /**
   * Long-term memory wiring (huntianAgent.md §memory). Present equips
   * memory_propose/memory_update/memory_recall/skill_propose; getTurnHosts
   * feeds step-1 scope resolution (the tool layer sees the turn's hosts).
   */
  memory?: Pick<CreateMemoryToolsDeps, 'getTurnHosts' | 'persistence'>;
  /**
   * Plugin-host delegated turn (`plugin-agent:*`). The host projects a fixed
   * contract surface, so the bundle is catalog-capabilities only: no harness
   * meta tools, no external tool pool, no late-registered tools. A tool the
   * contract does not know would kill the projection (`unavailable`).
   */
  delegated?: boolean;
  /**
   * A turn nobody is watching: the questions and the plan proposals are left
   * out of the surface.
   *
   * Both of those need a human — a question needs a transcript to be answered
   * in, and a proposal needs a plan store the operator is watching. A turn
   * with neither has to report instead of asking.
   */
  noQuestions?: boolean;
}

export function createPolicyOpsToolsBundle(input: CreatePolicyOpsToolsInput): PolicyOpsToolsBundle {
  const bundle = createAgentToolsFromCatalog(
    input.bridge,
    input.getExecutorContext,
    input.commandBlocklist,
    input.permissionMode,
    input.webSearchConfig,
    input.chatSessionId,
    input.toolOutputStore,
    input.toolResultDedup,
    { agentKind: input.agentKind, allowedCapabilityIds: input.allowedCapabilityIds },
  );
  const specs = bundle.specs ?? [];
  const chatSessionId = input.chatSessionId ?? 'global';
  const delegated = input.delegated === true;
  // ask_user is a harness-local meta tool: it joins tools + declarations but
  // never specs/specByToolName, so codegen and the permission engine keep
  // treating it as a non-catalog, side-effect-free tool.
  const askUser = createAskUserTool({
    chatSessionId,
    ...(input.turnId ? { turnId: input.turnId } : {}),
    ...(input.interactionScope ? { scope: input.interactionScope } : {}),
    ...(input.requestInteraction ? { requestInteraction: input.requestInteraction } : {}),
  });
  // plan_propose/plan_resume join the bundle only when the driver supplies
  // execution deps; like ask_user they stay out of specs/specByToolName
  // (harness-local meta tools — codegen and the catalog never see them).
  const planToolDeps = input.planExecution
    ? {
      ...input.planExecution,
      chatSessionId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.interactionScope ? { scope: input.interactionScope } : {}),
      ...(input.requestInteraction ? { requestInteraction: input.requestInteraction } : {}),
    }
    : undefined;
  const planPropose = planToolDeps ? createPlanProposeTool(planToolDeps) : undefined;
  const planResume = planToolDeps ? createPlanResumeTool(planToolDeps) : undefined;
  // The equipped set drives both the provider declarations and the callable
  // tool map (spec.md §6). The harness protocol tools (ask_user, the plan
  // gate, the equipped/todo bookkeeping) are not capabilities, so no group
  // governs them and they stay callable.
  const equipped = input.equipped ?? getEquippedToolsController(chatSessionId);
  const resetEquipped = createResetEquippedToolsTool({ equipped });
  const listEquipped = createListEquippedToolsTool({ equipped });
  const todoDeps = {
    chatSessionId,
    ...(input.todoPersistence ? { persistence: input.todoPersistence } : {}),
  };
  const todoWrite = createTodoWriteTool(todoDeps);
  const todoRead = createTodoReadTool(todoDeps);
  // The memory tools join only when the driver supplies turn-host resolution;
  // like todo they stay out of specs/specByToolName (harness-local meta tools).
  const memoryDeps = input.memory
    ? {
      chatSessionId,
      ...(input.turnId ? { turnId: input.turnId } : {}),
      getTurnHosts: input.memory.getTurnHosts,
      ...(input.memory.persistence ? { persistence: input.memory.persistence } : {}),
    }
    : undefined;
  const memoryPropose = memoryDeps ? createMemoryProposeTool(memoryDeps) : undefined;
  const memoryUpdate = memoryDeps ? createMemoryUpdateTool(memoryDeps) : undefined;
  const memoryRecall = memoryDeps ? createMemoryRecallTool(memoryDeps) : undefined;
  const skillPropose = memoryDeps ? createSkillProposeTool(memoryDeps) : undefined;

  // Delegated plugin-host turns project the contract surface only: the host
  // cannot render meta-tool activity, so none of them is created or exposed.
  // An unattended turn keeps the bookkeeping tools but drops the two that
  // need a human to answer them.
  const noQuestions = input.noQuestions === true;
  const metaTools: Record<string, AgentToolsBundle['tools'][string]> = delegated ? {} : {
    ...(noQuestions ? {} : { [ASK_USER_TOOL_NAME]: askUser }),
    [RESET_EQUIPPED_TOOLS_NAME]: resetEquipped,
    [LIST_EQUIPPED_TOOLS_NAME]: listEquipped,
    [TODO_WRITE_TOOL_NAME]: todoWrite,
    [TODO_READ_TOOL_NAME]: todoRead,
    ...(!noQuestions && planPropose ? { [PLAN_PROPOSE_TOOL_NAME]: planPropose } : {}),
    ...(!noQuestions && planResume ? { [PLAN_RESUME_TOOL_NAME]: planResume } : {}),
    ...(memoryPropose ? { [MEMORY_PROPOSE_TOOL_NAME]: memoryPropose } : {}),
    ...(memoryUpdate ? { [MEMORY_UPDATE_TOOL_NAME]: memoryUpdate } : {}),
    ...(memoryRecall ? { [MEMORY_RECALL_TOOL_NAME]: memoryRecall } : {}),
    ...(skillPropose ? { [SKILL_PROPOSE_TOOL_NAME]: skillPropose } : {}),
  };

  const capabilityByToolName = new Map(specs.map(spec => [spec.toolName, spec.capabilityId]));
  const catalogTools = bundle.tools;
  // Harness-local tools registered after construction (the spawn tool needs
  // the model, which is created after the bundle).
  const registeredTools = new Map<string, HarnessToolRegistration>();
  const externalProvider = !delegated && input.externalTools
    ? input.externalTools
    : () => EMPTY_EXTERNAL_TOOL_SNAPSHOT;
  // The external tool entries are built once and reused: they are pure
  // wrappers around a binding, and rebuilding them per step would hand the
  // model a different object identity for the same tool every step.
  const externalEntries = new Map<string, AgentToolsBundle['tools'][string]>();

  /**
   * The current external pool. The external groups are synced into the
   * equipped set first, so `isCapabilityAvailable` and `list_equipped_tools`
   * see them — and so a meta-group reset leaves them alone.
   */
  const readExternalTools = (): ExternalToolSnapshot => {
    const snapshot = externalProvider();
    equipped.syncExternalGroups(snapshot.groups);
    return snapshot;
  };

  const externalEntryFor = (
    binding: ExternalToolBinding,
  ): AgentToolsBundle['tools'][string] => {
    const existing = externalEntries.get(binding.name);
    if (existing) return existing;
    const entry = createExternalToolEntry(binding);
    externalEntries.set(binding.name, entry);
    return entry;
  };

  const buildTools = (): Record<string, AgentToolsBundle['tools'][string]> => {
    const current = equipped.get();
    const active: Record<string, AgentToolsBundle['tools'][string]> = { ...metaTools };
    for (const [toolName, toolEntry] of Object.entries(catalogTools)) {
      const capabilityId = capabilityByToolName.get(toolName);
      if (capabilityId === undefined) continue;
      if (!isCapabilityAvailable(current, capabilityId)) continue;
      active[toolName] = toolEntry;
    }
    for (const [toolName, registration] of registeredTools) {
      active[toolName] = registration.tool;
    }
    for (const binding of readExternalTools().bindings) {
      if (!isCapabilityAvailable(current, binding.capabilityId)) continue;
      active[binding.name] = externalEntryFor(binding);
    }
    return active;
  };

  const buildDeclarations = (): LanguageModelV4FunctionTool[] => {
    const current = equipped.get();
    const activeSpecs = specs.filter(spec => isCapabilityAvailable(current, spec.capabilityId));
    if (delegated) return buildToolDeclarations(activeSpecs);
    const external = readExternalTools().bindings
      .filter(binding => isCapabilityAvailable(current, binding.capabilityId))
      .map(externalToolDeclaration);
    return [
      ...buildToolDeclarations(activeSpecs),
      ...(noQuestions ? [] : [askUserDeclaration()]),
      resetEquippedToolsDeclaration(),
      listEquippedToolsDeclaration(),
      todoWriteDeclaration(),
      todoReadDeclaration(),
      ...(!noQuestions && planPropose ? [planProposeDeclaration(), planResumeDeclaration()] : []),
      ...(memoryPropose
        ? [memoryProposeDeclaration(), memoryUpdateDeclaration(), memoryRecallDeclaration(), skillProposeDeclaration()]
        : []),
      ...[...registeredTools.values()].map(registration => registration.declaration),
      ...external,
    ];
  };

  const knownToolNames = new Set<string>([
    ...Object.keys(catalogTools),
    ...Object.keys(metaTools),
  ]);

  return {
    ...bundle,
    tools: {
      ...catalogTools,
      ...metaTools,
    },
    specs,
    specByToolName: new Map(specs.map(spec => [spec.toolName, spec])),
    declarations: buildDeclarations(),
    equipped,
    buildDeclarations,
    buildTools,
    isKnownTool: (toolName) =>
      knownToolNames.has(toolName)
      || registeredTools.has(toolName)
      || readExternalTools().bindings.some(binding => binding.name === toolName),
    isToolEquipped: (toolName) => {
      if (metaTools[toolName] || registeredTools.has(toolName)) return true;
      const external = readExternalTools().bindings.find(binding => binding.name === toolName);
      if (external) return isCapabilityAvailable(equipped.get(), external.capabilityId);
      const capabilityId = capabilityByToolName.get(toolName);
      if (capabilityId === undefined) return false;
      return isCapabilityAvailable(equipped.get(), capabilityId);
    },
    externalTools: readExternalTools,
    externalBindingFor: (toolName) =>
      readExternalTools().bindings.find(binding => binding.name === toolName),
    externalToolNameForCapability: (capabilityId) =>
      readExternalTools().bindings.find(binding => binding.capabilityId === capabilityId)?.name,
    registerHarnessTool: (registration) => {
      // The delegated surface is frozen at construction: late additions
      // (agent_spawn) would escape the host's contract projection.
      if (delegated) return;
      registeredTools.set(registration.name, registration);
    },
  };
}
