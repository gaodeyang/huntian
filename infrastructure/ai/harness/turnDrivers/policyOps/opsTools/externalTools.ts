/**
 * External tools in the agent's pool (docs/huntian/spec.md §8).
 *
 * An external tool is catalog-free: it has no capability spec, so codegen
 * never sees it and no other agent surface gains it. What it does have is a
 * synthetic capability id — which is what lets a permission rule name it and
 * what lets it live in an `external` group.
 *
 * The input schema is the one the source declared, verbatim: an MCP server
 * may use a richer JSON Schema than the catalog's flat field shape, and the
 * server validates its own arguments anyway.
 */

import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import type { AgentToolsBundle } from '../../../capabilityTools';
import type { ExternalToolBinding } from '../../../externalTools/types';

/**
 * Coerces a source-declared input schema into something a provider accepts.
 * A schema that is not an object schema is replaced by an open object: the
 * source's own validation still applies on the far side.
 */
export function toProviderInputSchema(inputSchema: unknown): JSONSchema7 {
  if (!inputSchema || typeof inputSchema !== 'object' || Array.isArray(inputSchema)) {
    return { type: 'object', properties: {}, additionalProperties: true };
  }
  const schema = inputSchema as Record<string, unknown>;
  if (schema.type === undefined) {
    return { ...schema, type: 'object' } as JSONSchema7;
  }
  return schema as JSONSchema7;
}

/** The callable tool entry for an external tool. */
export function createExternalToolEntry(
  binding: ExternalToolBinding,
): AgentToolsBundle['tools'][string] {
  return tool({
    description: binding.description,
    inputSchema: jsonSchema(toProviderInputSchema(binding.inputSchema)),
    execute: async (input: Record<string, unknown>) => binding.execute(input ?? {}),
  }) as AgentToolsBundle['tools'][string];
}

/** The provider-layer declaration so the loop offers the tool to the model. */
export function externalToolDeclaration(
  binding: ExternalToolBinding,
): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: binding.name,
    description: binding.description,
    inputSchema: toProviderInputSchema(binding.inputSchema),
  };
}
