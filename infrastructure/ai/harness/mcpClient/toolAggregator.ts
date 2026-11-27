/**
 * External tool aggregation (docs/huntian/spec.md §8.1 and §6).
 *
 * Tools contributed by MCP servers and by plugins are *external*: they join
 * an `external` tool group, which `reset_equipped_tools` never touches, and
 * they are evaluated by the permission engine like any other call. Being
 * "from an external server" grants nothing.
 *
 * This module is pure — descriptors in, groups and registrations out — so
 * the naming rules (uniqueness, model-safe characters, length caps) are
 * testable without a server.
 */

import type { ToolGroup } from '../turnDrivers/policyOps/opsTools/toolGroups';
import {
  capDescription,
  externalCapabilityId,
  sanitizeToolName,
  sourceSlug,
  uniqueToolName,
  uniqueToolSlug,
} from '../externalTools/naming';
import type {
  ExternalToolRegistration,
  ExternalToolSource,
} from '../externalTools/types';
import { MCP_DESCRIPTION_MAX_CHARS } from './types';

export { sanitizeToolName, sourceSlug, capDescription };

export type { ExternalToolRegistration, ExternalToolSource };

export interface ExternalToolDescriptor {
  source: ExternalToolSource;
  /** The tool's name at the server. */
  toolName: string;
  description: string;
  inputSchema: unknown;
  /** True when the server declared the tool read-only. */
  readOnly?: boolean;
}

/**
 * Turns the discovered tools into external groups and registrations.
 *
 * Names are made unique by construction: the source slug prefixes the tool
 * name, and a numeric suffix breaks a residual collision.
 */
export function aggregateExternalTools(
  descriptors: readonly ExternalToolDescriptor[],
): { groups: ToolGroup[]; registrations: ExternalToolRegistration[] } {
  const usedNames = new Set<string>();
  const usedSlugs = new Map<string, Set<string>>();
  const byGroup = new Map<
    string,
    { label: string; scope: 'mcp' | 'plugin'; stale: boolean; registrations: ExternalToolRegistration[] }
  >();

  for (const descriptor of descriptors) {
    let slugs = usedSlugs.get(descriptor.source.sourceName);
    if (!slugs) {
      slugs = new Set<string>();
      usedSlugs.set(descriptor.source.sourceName, slugs);
    }
    const slug = uniqueToolSlug(descriptor.toolName, slugs);
    const name = uniqueToolName(descriptor.source.sourceName, slug, usedNames);
    const capabilityId = externalCapabilityId(
      descriptor.source.scope,
      descriptor.source.sourceName,
      slug,
    );
    const registration: ExternalToolRegistration = {
      name,
      capabilityId,
      description: capDescription(descriptor.description, MCP_DESCRIPTION_MAX_CHARS),
      inputSchema: descriptor.inputSchema,
      remoteName: descriptor.toolName,
      groupId: descriptor.source.groupId,
      sourceName: descriptor.source.sourceName,
      scope: descriptor.source.scope,
      stale: descriptor.source.stale === true,
      policy: {
        // A server that does not declare the tool read-only is assumed to be
        // able to write: the conservative self-check then asks before the
        // call, and only a declared read-only tool passes silently.
        write: descriptor.readOnly !== true,
        selfCheck: 'conservative',
      },
    };

    const group = byGroup.get(descriptor.source.groupId);
    if (group) {
      group.registrations.push(registration);
    } else {
      byGroup.set(descriptor.source.groupId, {
        label: descriptor.source.label,
        scope: descriptor.source.scope,
        stale: descriptor.source.stale === true,
        registrations: [registration],
      });
    }
  }

  const groups: ToolGroup[] = [];
  const registrations: ExternalToolRegistration[] = [];
  for (const [groupId, group] of byGroup) {
    groups.push({
      id: groupId,
      label: group.label,
      scope: 'external',
      capabilityIds: group.registrations.map(registration => registration.capabilityId),
      enabled: true,
    });
    registrations.push(...group.registrations);
  }

  return { groups, registrations };
}
