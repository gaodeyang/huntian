import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';
import type { WebSearchConfig, AIPermissionMode } from '../../../types';
import type { ExecutorContext, HuntianBridge } from '../../../cattyAgent/executor';
import type { AgentKind } from '../../../agentKinds';
import {
  createCattyToolsFromCatalog,
  type CattyToolSpec,
  type CattyToolsBundle,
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

export type PolicyOpsToolSpec = CattyToolSpec;

export interface PolicyOpsToolsBundle extends CattyToolsBundle {
  specs: PolicyOpsToolSpec[];
  specByToolName: Map<string, PolicyOpsToolSpec>;
  /** Provider-layer tool declarations for LanguageModelV4CallOptions.tools. */
  declarations: LanguageModelV4FunctionTool[];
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
}

export function createPolicyOpsToolsBundle(input: CreatePolicyOpsToolsInput): PolicyOpsToolsBundle {
  const bundle = createCattyToolsFromCatalog(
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
  // ask_user is a harness-local meta tool: it joins tools + declarations but
  // never specs/specByToolName, so codegen and the permission engine keep
  // treating it as a non-catalog, side-effect-free tool.
  const askUser = createAskUserTool({
    chatSessionId: input.chatSessionId ?? 'global',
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
      chatSessionId: input.chatSessionId ?? 'global',
      ...(input.turnId ? { turnId: input.turnId } : {}),
      ...(input.interactionScope ? { scope: input.interactionScope } : {}),
      ...(input.requestInteraction ? { requestInteraction: input.requestInteraction } : {}),
    }
    : undefined;
  const planPropose = planToolDeps ? createPlanProposeTool(planToolDeps) : undefined;
  const planResume = planToolDeps ? createPlanResumeTool(planToolDeps) : undefined;
  return {
    ...bundle,
    tools: {
      ...bundle.tools,
      [ASK_USER_TOOL_NAME]: askUser,
      ...(planPropose ? { [PLAN_PROPOSE_TOOL_NAME]: planPropose } : {}),
      ...(planResume ? { [PLAN_RESUME_TOOL_NAME]: planResume } : {}),
    },
    specs,
    specByToolName: new Map(specs.map(spec => [spec.toolName, spec])),
    declarations: [
      ...buildToolDeclarations(specs),
      askUserDeclaration(),
      ...(planPropose ? [planProposeDeclaration(), planResumeDeclaration()] : []),
    ],
  };
}
