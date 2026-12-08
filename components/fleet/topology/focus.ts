/**
 * What the picture shows.
 *
 * The mockup's rail narrows the canvas to one question at a time: how many
 * machines there are, how they are grouped, which clusters they are in, what
 * they are labelled, and which of them are broken. The same question asked of
 * a different fleet is a different picture, so the answer is a filter over the
 * topology rather than a mode of the canvas.
 *
 * The filter runs before the layout, so a narrowed picture is packed for what
 * is left: a group holding one of the nine machines is a box around one
 * machine, not a box around nine with eight gaps.
 */

import type { TopologyIssue, TopologyNode, TopologyRegion } from '../../../domain/fleetTopology';

export type TopologyFocus = 'all' | 'groups' | 'clusters' | 'tags' | 'issues';

export type FocusInput = {
  nodes: readonly TopologyNode[];
  regions: readonly TopologyRegion[];
  issues: readonly TopologyIssue[];
};

export type FocusedTopology = {
  nodes: TopologyNode[];
  regions: TopologyRegion[];
};

/** Every ancestor of a slash path, deepest last: `a/b/c` -> a, a/b, a/b/c. */
function ancestorPaths(groupPath: string): string[] {
  const parts = groupPath.split('/').filter(Boolean);
  const paths: string[] = [];
  for (let depth = 1; depth <= parts.length; depth += 1) {
    paths.push(parts.slice(0, depth).join('/'));
  }
  return paths;
}

export function focusTopology(
  focus: TopologyFocus,
  { nodes, regions, issues }: FocusInput,
): FocusedTopology {
  if (focus === 'all') {
    return { nodes: [...nodes], regions: [...regions] };
  }

  const brokenHostIds = new Set<string>();
  for (const issue of issues) {
    brokenHostIds.add(issue.hostId);
    brokenHostIds.add(issue.relatedId);
  }

  // The regions are the authority on who is in a cluster: a machine's card
  // says which clusters it is in, but the region is what is actually drawn.
  const clusterMemberIds = new Set<string>();
  for (const region of regions) {
    for (const hostId of region.hostIds) clusterMemberIds.add(hostId);
  }

  const keepHost = (node: TopologyNode): boolean => {
    if (focus === 'groups') return Boolean(node.groupPath);
    if (focus === 'clusters') return clusterMemberIds.has(node.hostId ?? node.id);
    if (focus === 'tags') return (node.tags?.length ?? 0) > 0;
    return brokenHostIds.has(node.hostId ?? node.id);
  };

  const keptHosts = nodes.filter(node => node.kind === 'host' && keepHost(node));
  const keptHostIds = new Set(keptHosts.map(node => node.hostId ?? node.id));

  // The groups that hold what is kept, and the groups above them: a nested
  // group whose parent is gone would float free of the picture.
  const keptGroupPaths = new Set<string>();
  for (const node of keptHosts) {
    if (!node.groupPath) continue;
    for (const path of ancestorPaths(node.groupPath)) keptGroupPaths.add(path);
  }
  for (const region of regions) {
    if (focus !== 'clusters') continue;
    for (const path of ancestorPaths(region.groupPath)) keptGroupPaths.add(path);
  }
  if (focus === 'groups') {
    for (const node of nodes) {
      if (node.kind !== 'group' || !node.groupPath) continue;
      for (const path of ancestorPaths(node.groupPath)) keptGroupPaths.add(path);
    }
  }

  const keptNodes = nodes.filter(node => {
    if (node.kind === 'host') return keptHostIds.has(node.hostId ?? node.id);
    if (node.kind === 'group') return Boolean(node.groupPath) && keptGroupPaths.has(node.groupPath);
    // The infrastructure belongs to the whole fleet, not to one question about
    // it, so it only appears in the full picture.
    return false;
  });

  const keptRegions = regions.filter(region => (
    region.hostIds.some(hostId => keptHostIds.has(hostId))
  ));

  return { nodes: keptNodes, regions: keptRegions };
}

/** The counts the rail shows beside each question. */
export type FocusCounts = {
  hosts: number;
  groups: number;
  clusters: number;
  tags: number;
  issues: number;
};

export function focusCounts(
  { nodes, regions, issues }: FocusInput,
): FocusCounts {
  const groups = new Set<string>();
  const tags = new Set<string>();
  let hosts = 0;
  for (const node of nodes) {
    if (node.kind === 'host') {
      hosts += 1;
      for (const tag of node.tags ?? []) tags.add(tag);
      continue;
    }
    if (node.kind === 'group' && node.groupPath) groups.add(node.groupPath);
  }
  return {
    hosts,
    groups: groups.size,
    clusters: regions.length,
    tags: tags.size,
    issues: issues.length,
  };
}
