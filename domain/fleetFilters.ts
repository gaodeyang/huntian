/**
 * Narrowing the fleet picture.
 *
 * A filter answers "what am I looking at?" without hiding the fleet. The
 * machines that do not match are dropped from the drawing, and the containers
 * around the ones that do are kept, so the structure stays readable while the
 * picture is narrowed.
 *
 * The three kinds are the three things the vault knows about a machine beyond
 * where it sits: the group it belongs to, the cluster it is in, and the tags
 * it carries.
 */

import { listClusters, resolveCluster } from './fleetCluster';
import { hostMatchesGroupPath } from './selectHostSelection';
import type { GroupCluster, GroupConfig, Host } from './models';

export type FleetFilterKind = 'group' | 'cluster' | 'tag';

export interface FleetFilterOption {
  kind: FleetFilterKind;
  id: string;
  label: string;
  count: number;
}

/** A filter and what it selects. */
export interface FleetFilter {
  kind: FleetFilterKind;
  id: string;
}

/**
 * The groups a set of machines lives in, and the groups above them.
 *
 * The ancestors come along because a machine filed under `prod/web/canary`
 * belongs to a container that sits inside another one: dropping `prod` would
 * leave the machine floating outside the tree it is part of.
 */
export function groupPathsForHosts(hosts: readonly Host[]): string[] {
  const paths = new Set<string>();
  for (const host of hosts) {
    const parts = (host.group?.trim() ?? '').split('/').filter(Boolean);
    for (let index = 1; index <= parts.length; index += 1) {
      paths.add(parts.slice(0, index).join('/'));
    }
  }
  return [...paths].sort((a, b) => a.localeCompare(b));
}

/**
 * The tags a machine carries, including the ones its groups carry.
 *
 * Group tags are inherited the way the vault's other group defaults are: a
 * machine filed under `prod/web` carries the tags of `prod` and of `prod/web`.
 */
export function hostTags(host: Host, groupConfigs: readonly GroupConfig[]): Set<string> {
  const tags = new Set(host.tags ?? []);
  const parts = (host.group?.trim() ?? '').split('/').filter(Boolean);
  for (let index = 1; index <= parts.length; index += 1) {
    const path = parts.slice(0, index).join('/');
    const config = groupConfigs.find(candidate => candidate.path === path);
    for (const tag of config?.tags ?? []) tags.add(tag);
  }
  return tags;
}

/** The cluster with this id, and the group that owns it. */
function findCluster(
  groupConfigs: readonly GroupConfig[],
  clusterId: string,
): { cluster: GroupCluster; groupPath: string } | null {
  for (const config of groupConfigs) {
    for (const cluster of listClusters(config)) {
      if (cluster.id === clusterId) return { cluster, groupPath: config.path };
    }
  }
  return null;
}

/**
 * The machines a filter keeps.
 *
 * A cluster resolves against the vault first: a machine that has moved out of
 * the cluster's group is no longer a member of it, so it is not kept. That is
 * the same rule the cluster surfaces report drift with.
 */
export function hostsMatchingFleetFilter(
  hosts: readonly Host[],
  filter: FleetFilter,
  groupConfigs: readonly GroupConfig[],
): Host[] {
  if (filter.kind === 'group') {
    return hosts.filter(host => hostMatchesGroupPath(host, filter.id));
  }
  if (filter.kind === 'tag') {
    return hosts.filter(host => hostTags(host, groupConfigs).has(filter.id));
  }
  const found = findCluster(groupConfigs, filter.id);
  if (!found) return [];
  const resolved = resolveCluster(found.cluster, found.groupPath, [...hosts]);
  const members = new Set(resolved.hostIds);
  return hosts.filter(host => members.has(host.id));
}

/**
 * The chips a scope offers.
 *
 * A chip with nothing to select is not a chip: a group with no machines and a
 * cluster whose members have all drifted out would narrow the picture to
 * nothing, which is a dead end rather than a filter.
 */
export function fleetFilterOptions(
  hosts: readonly Host[],
  groupPaths: readonly string[],
  groupConfigs: readonly GroupConfig[],
): FleetFilterOption[] {
  const options: FleetFilterOption[] = [];

  for (const path of groupPaths) {
    const count = hosts.filter(host => hostMatchesGroupPath(host, path)).length;
    if (count === 0) continue;
    options.push({ kind: 'group', id: path, label: path, count });
  }

  for (const config of groupConfigs) {
    for (const cluster of listClusters(config)) {
      const resolved = resolveCluster(cluster, config.path, [...hosts]);
      if (resolved.hostIds.length === 0) continue;
      options.push({ kind: 'cluster', id: cluster.id, label: cluster.name, count: resolved.hostIds.length });
    }
  }

  const tagCounts = new Map<string, number>();
  for (const host of hosts) {
    for (const tag of hostTags(host, groupConfigs)) {
      tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
    }
  }
  for (const [tag, count] of [...tagCounts.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    options.push({ kind: 'tag', id: tag, label: tag, count });
  }

  return options;
}
