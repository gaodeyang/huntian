/**
 * `reset_equipped_tools` / `list_equipped_tools` — the equipped-tool meta
 * tools (docs/huntian/spec.md §6).
 *
 * Harness-local meta tools like ask_user and plan_propose: never catalog
 * capabilities, so codegen and the other agent surfaces never see them.
 *
 * `reset_equipped_tools` uses REPLACEMENT semantics: every meta group that is
 * not named is deactivated, named meta groups are activated, and external
 * groups (plugins / MCP servers, Phase 9) are never touched. The equipped set
 * is mutable mid-turn, so the loop rebuilds the provider-layer tool
 * declaration before every step — a deactivated tool disappears from the
 * model's tool list immediately.
 */

import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import type { AgentToolsBundle } from '../../../capabilityTools';
import {
  applyResetEquippedTools,
  describeEquippedTools,
  type EquippedTools,
  type EquippedToolsController,
} from './toolGroups';

export const RESET_EQUIPPED_TOOLS_NAME = 'reset_equipped_tools';
export const LIST_EQUIPPED_TOOLS_NAME = 'list_equipped_tools';

export interface ResetEquippedToolsInput {
  /** Group ids to activate. Every other meta group is deactivated. */
  to_activate: string[];
}

const RESET_EQUIPPED_TOOLS_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    to_activate: {
      type: 'array',
      description: 'The group ids to equip. This REPLACES the current meta selection: every meta group you leave out is deactivated. External groups (from plugins or MCP servers) are never affected.',
      items: { type: 'string' },
    },
  },
  required: ['to_activate'],
  additionalProperties: false,
};

const RESET_EQUIPPED_TOOLS_DESCRIPTION =
  'Replace the set of equipped tool groups. This REPLACES the current selection — every meta group you do not name is deactivated immediately and its tools vanish from your tool list. Name the groups you need; call list_equipped_tools first to see the available group ids. External groups contributed by plugins or MCP servers are never deactivated by this tool.';

const LIST_EQUIPPED_TOOLS_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const LIST_EQUIPPED_TOOLS_DESCRIPTION =
  'Report the tool groups you currently have equipped, with each group id, its label, and how many capabilities it carries. Call this before reset_equipped_tools to learn the valid group ids.';

/** The tool-result body for a reset: what is equipped now, and what was ignored. */
export function resetEquippedToolsResultContent(
  equipped: EquippedTools,
  unknownGroupIds: readonly string[],
  externalGroupIds: readonly string[],
): string {
  const lines = ['Tool groups updated. Equipped groups now:'];
  lines.push(describeEquippedTools(equipped));
  if (unknownGroupIds.length > 0) {
    lines.push(
      `Unknown group id(s) ignored: ${unknownGroupIds.join(', ')}. Call list_equipped_tools for the valid ids.`,
    );
  }
  if (externalGroupIds.length > 0) {
    lines.push(
      `External group(s) are not controlled by reset_equipped_tools and were left as they were: ${externalGroupIds.join(', ')}.`,
    );
  }
  return lines.join('\n');
}

export function listEquippedToolsResultContent(equipped: EquippedTools): string {
  return [
    'Equipped tool groups:',
    describeEquippedTools(equipped),
    '',
    `Active meta groups: ${equipped.activeMetaGroupIds.length ? equipped.activeMetaGroupIds.join(', ') : '(none)'}`,
  ].join('\n');
}

export interface CreateMetaToolDeps {
  equipped: EquippedToolsController;
}

export function createResetEquippedToolsTool(
  deps: CreateMetaToolDeps,
): AgentToolsBundle['tools'][string] {
  return tool({
    description: RESET_EQUIPPED_TOOLS_DESCRIPTION,
    inputSchema: jsonSchema<ResetEquippedToolsInput>(RESET_EQUIPPED_TOOLS_INPUT_SCHEMA),
    execute: async (input) => {
      const requested = Array.isArray(input.to_activate) ? input.to_activate : [];
      const result = applyResetEquippedTools(deps.equipped.get(), requested);
      deps.equipped.set(result.equipped);
      return resetEquippedToolsResultContent(
        result.equipped,
        result.unknownGroupIds,
        result.externalGroupIds,
      );
    },
  }) as AgentToolsBundle['tools'][string];
}

export function createListEquippedToolsTool(
  deps: CreateMetaToolDeps,
): AgentToolsBundle['tools'][string] {
  return tool({
    description: LIST_EQUIPPED_TOOLS_DESCRIPTION,
    inputSchema: jsonSchema<Record<string, never>>(LIST_EQUIPPED_TOOLS_INPUT_SCHEMA),
    execute: async () => listEquippedToolsResultContent(deps.equipped.get()),
  }) as AgentToolsBundle['tools'][string];
}

/** Provider-layer declarations so the self-written loop offers both tools. */
export function resetEquippedToolsDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: RESET_EQUIPPED_TOOLS_NAME,
    description: RESET_EQUIPPED_TOOLS_DESCRIPTION,
    inputSchema: RESET_EQUIPPED_TOOLS_INPUT_SCHEMA,
  };
}

export function listEquippedToolsDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: LIST_EQUIPPED_TOOLS_NAME,
    description: LIST_EQUIPPED_TOOLS_DESCRIPTION,
    inputSchema: LIST_EQUIPPED_TOOLS_INPUT_SCHEMA,
  };
}
