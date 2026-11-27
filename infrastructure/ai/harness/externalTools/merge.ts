/**
 * Merging external tool snapshots (docs/huntian/spec.md §8).
 *
 * MCP servers and plugins each aggregate their own tools into a snapshot with
 * names unique *within* that source. Two different sources can still sanitize
 * to the same model-visible name (an MCP server `com_example_fs` and a plugin
 * `com.example.fs` both flatten to `com_example_fs`), so the merge re-uniquifies
 * names across sources. Capability ids never collide — they carry the source
 * scope and name — so groups and permission rules are unaffected by a rename.
 *
 * The module is pure so the collision rules are testable without a server.
 */

import type { ToolGroup } from '../turnDrivers/policyOps/opsTools/toolGroups';
import type { ExternalToolBinding, ExternalToolSnapshot } from './types';

/**
 * Concatenates snapshots in argument order. Earlier sources keep their names;
 * a later source whose name is already taken gets a numeric suffix. The result
 * is deterministic, so a name does not drift between loop steps.
 */
export function mergeExternalToolSnapshots(
  ...snapshots: ExternalToolSnapshot[]
): ExternalToolSnapshot {
  const groups: ToolGroup[] = [];
  const groupIds = new Set<string>();
  const bindings: ExternalToolBinding[] = [];
  const usedNames = new Set<string>();

  for (const snapshot of snapshots) {
    for (const group of snapshot.groups) {
      if (groupIds.has(group.id)) continue;
      groupIds.add(group.id);
      groups.push(group);
    }
    for (const binding of snapshot.bindings) {
      let name = binding.name;
      if (usedNames.has(name)) {
        let suffix = 2;
        while (usedNames.has(`${binding.name}_${suffix}`)) suffix += 1;
        name = `${binding.name}_${suffix}`;
      }
      usedNames.add(name);
      bindings.push(name === binding.name ? binding : { ...binding, name });
    }
  }

  return { groups, bindings };
}
