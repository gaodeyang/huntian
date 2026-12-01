/**
 * The fleet's unit of isolation: the top-level group.
 *
 * `prod/web` and `prod/db` are one environment — the same release cadence, the
 * same operators, the same set of shared secrets — so what the fleet learns
 * about them is learned together. `staging` is another environment. The fleet
 * therefore keeps its own state (the canvas layout, the release history, the
 * agent's memory of the machines) per top-level group, so that nothing learned
 * in one environment is offered in another.
 *
 * The scope is the FIRST segment of a group path, never the whole path: the
 * group tree is a filing cabinet, and a cabinet is the unit, not the drawer.
 * A machine with no group belongs to no environment, which is its own scope
 * rather than a member of every one of them.
 */

import type { Host } from './models';

/** The scope of the machines that belong to no group. */
export const FLEET_UNGROUPED_SCOPE = '';

/**
 * A scope the fleet can be looked at through.
 *
 * A string is a top-level group — `''` being the machines that belong to no
 * group. `null` is the aggregate view: every scope at once, for the operator
 * who wants to see the whole fleet rather than one environment.
 */
export type FleetScope = string | null;

/** The first segment of a group path — the environment the group lives in. */
export function topLevelGroupPath(groupPath: string | null | undefined): string {
  if (typeof groupPath !== 'string') return FLEET_UNGROUPED_SCOPE;
  const segments = groupPath
    .replace(/\\/g, '/')
    .split('/')
    .map(part => part.trim())
    .filter(Boolean);
  return segments[0] ?? FLEET_UNGROUPED_SCOPE;
}

/** The environment a machine belongs to. */
export function hostScopePath(host: Pick<Host, 'group'>): string {
  return topLevelGroupPath(host.group);
}

/**
 * Whether a group path lives in a scope.
 *
 * The ungrouped scope holds the ungrouped group only: it is the absence of an
 * environment, not an environment that contains every other one.
 */
export function scopeContainsGroup(scopePath: string, groupPath: string): boolean {
  const scope = topLevelGroupPath(scopePath);
  const group = topLevelGroupPath(groupPath);
  if (!scope) return !group;
  return group === scope;
}

/** Whether a machine lives in a scope. The aggregate scope holds every machine. */
export function hostInScope(host: Pick<Host, 'group'>, scope: FleetScope): boolean {
  if (scope === null) return true;
  return hostScopePath(host) === topLevelGroupPath(scope);
}

/** The scopes a set of machines spans, the ungrouped one first. */
export function collectScopePaths(hosts: ReadonlyArray<Pick<Host, 'group'>>): string[] {
  const scopes = new Set<string>();
  for (const host of hosts) scopes.add(hostScopePath(host));
  return Array.from(scopes).sort((a, b) => {
    if (a === FLEET_UNGROUPED_SCOPE) return b === FLEET_UNGROUPED_SCOPE ? 0 : -1;
    if (b === FLEET_UNGROUPED_SCOPE) return 1;
    return a.localeCompare(b);
  });
}

/** The machines of a scope. */
export function hostsInScope<T extends Pick<Host, 'group'>>(
  hosts: readonly T[],
  scope: FleetScope,
): T[] {
  if (scope === null) return [...hosts];
  const path = topLevelGroupPath(scope);
  return hosts.filter(host => hostScopePath(host) === path);
}

/**
 * The scopes a set of group paths spans — the environments the group tree
 * actually has, whether or not a machine sits in them.
 */
export function collectScopePathsFromGroups(groupPaths: readonly string[]): string[] {
  const scopes = new Set<string>();
  for (const path of groupPaths) scopes.add(topLevelGroupPath(path));
  return Array.from(scopes).sort((a, b) => {
    if (a === FLEET_UNGROUPED_SCOPE) return b === FLEET_UNGROUPED_SCOPE ? 0 : -1;
    if (b === FLEET_UNGROUPED_SCOPE) return 1;
    return a.localeCompare(b);
  });
}

/**
 * What one scope of the fleet is made of.
 *
 * `hosts` are the machines of the scope; `groupPaths` are the groups the
 * picture draws.
 */
export interface FleetScopeView {
  hosts: Host[];
  groupPaths: string[];
}

/**
 * The picture of one scope.
 *
 * A scope holds its own machines — and the machines they reach through a jump
 * host. A bastion is often filed under a group of its own (`infra`) while the
 * machines it carries live in `prod`; dropping it would hide the very
 * relationship the topology exists to show, and would make the jump chain look
 * broken. What stays separate is the fleet's own state: the picture is stored
 * per environment, even when one picture shows a machine from another.
 */
export function scopeView(
  hosts: readonly Host[],
  customGroups: readonly string[],
  scope: FleetScope,
): FleetScopeView {
  if (scope === null) {
    return { hosts: [...hosts], groupPaths: [...customGroups] };
  }
  const target = topLevelGroupPath(scope);
  const byId = new Map(hosts.map(host => [host.id, host]));
  const included = new Set<string>();
  const queue: Host[] = [];
  for (const host of hosts) {
    if (hostScopePath(host) !== target) continue;
    included.add(host.id);
    queue.push(host);
  }
  while (queue.length > 0) {
    const host = queue.shift();
    if (!host) break;
    for (const id of host.hostChain?.hostIds ?? []) {
      if (included.has(id)) continue;
      const next = byId.get(id);
      if (!next) continue;
      included.add(id);
      queue.push(next);
    }
  }

  const scopedHosts = hosts.filter(host => included.has(host.id));
  const groups = new Set<string>();
  for (const path of customGroups) {
    if (topLevelGroupPath(path) === target) groups.add(path);
  }
  for (const host of scopedHosts) {
    const group = host.group?.trim();
    if (group) groups.add(group);
  }
  return { hosts: scopedHosts, groupPaths: [...groups] };
}

/**
 * A storage key for a scope.
 *
 * `encodeURIComponent` is injective and escapes the separator, so two scopes
 * can never land on the same key. The two reserved scopes are written with a
 * `%` prefix, which `encodeURIComponent` always escapes in a group name, so
 * even a group called `all` cannot land on the aggregate key.
 */
export function scopeStorageKey(scope: FleetScope): string {
  if (scope === null) return 'scope:%all';
  const path = topLevelGroupPath(scope);
  if (!path) return 'scope:%none';
  return `scope:${encodeURIComponent(path)}`;
}

/** Whether a scope covers another one — the aggregate scope covers every scope. */
export function scopeCovers(scope: FleetScope, other: FleetScope): boolean {
  if (scope === null) return true;
  if (other === null) return false;
  return topLevelGroupPath(scope) === topLevelGroupPath(other);
}
