/**
 * Fleet target resolution: a group path → the machines in it, and a list of
 * machine ids → the same machines.
 *
 * The vault owns the host list, so the app registers the resolver once
 * (AppSideEffects) and the harness reads it from here. The harness never
 * reaches into the vault state itself, and the registry never holds
 * credentials — a target is a host id and a display name.
 *
 * Two questions are asked of the app, and they are different questions. A rule
 * — a group — is resolved by scanning the vault for the machines under it. A
 * frozen list — the machines a release names — is resolved by looking those
 * machines up. The second is what a composed rollout carries, because its
 * target has already been decided and must not be re-decided.
 */

import { hostMatchesGroupPath } from '../../../../domain/selectHostSelection';
import { normalizeGroupTargetPath } from '../../../../domain/hostGroupPathMutations';
import type { FleetTarget, FleetTargetResolver } from './types';

export interface FleetHostLike {
  id: string;
  label?: string;
  hostname?: string;
  group?: string;
}

/** Resolves a frozen list of machine ids into their targets. */
export type FleetTargetIdResolver = (hostIds: readonly string[]) => FleetTarget[];

/**
 * Builds the target list for a group path. A host matches when its group is
 * the path itself or nested below it — the same semantics the vault tree and
 * the group rule targets use.
 */
export function buildFleetTargets(
  hosts: readonly FleetHostLike[],
  group: string,
): FleetTarget[] {
  const groupPath = normalizeGroupTargetPath(group);
  if (!groupPath) return [];
  return hosts
    .filter(host => hostMatchesGroupPath(host, groupPath))
    .map(host => {
      const hostname = host.hostname?.trim() ?? '';
      const label = host.label?.trim() || hostname || host.id;
      return {
        hostId: host.id,
        hostname: hostname || label,
        ...(host.group?.trim() ? { groupPath: host.group.trim() } : {}),
        label,
      };
    });
}

/**
 * Builds the targets of a frozen list of machine ids.
 *
 * The order of the list is kept, because the list is the order the release
 * names its machines in and the approval card shows them in that order. An id
 * the vault no longer has is left out rather than invented.
 */
export function buildFleetTargetsByIds(
  hosts: readonly FleetHostLike[],
  hostIds: readonly string[],
): FleetTarget[] {
  const byId = new Map(hosts.map(host => [host.id, host]));
  const targets: FleetTarget[] = [];
  for (const hostId of hostIds) {
    const host = byId.get(hostId);
    if (!host) continue;
    const hostname = host.hostname?.trim() ?? '';
    const label = host.label?.trim() || hostname || host.id;
    targets.push({
      hostId: host.id,
      hostname: hostname || label,
      ...(host.group?.trim() ? { groupPath: host.group.trim() } : {}),
      label,
    });
  }
  return targets;
}

let resolver: FleetTargetResolver | undefined;
let idResolver: FleetTargetIdResolver | undefined;

/** Registers the app-provided resolver; undefined clears it. */
export function setFleetTargetResolver(next: FleetTargetResolver | undefined): void {
  resolver = next;
}

/** Registers the app-provided by-id resolver; undefined clears it. */
export function setFleetTargetIdResolver(next: FleetTargetIdResolver | undefined): void {
  idResolver = next;
}

export function getFleetTargetResolver(): FleetTargetResolver | undefined {
  return resolver;
}

export function getFleetTargetIdResolver(): FleetTargetIdResolver | undefined {
  return idResolver;
}

/**
 * The targets of a group path. Empty when no resolver is registered (a
 * harness running outside the app) or when the group holds no hosts.
 */
export function resolveFleetTargets(group: string): FleetTarget[] {
  if (!resolver) return [];
  return resolver(group);
}

/**
 * The targets of a frozen list of machine ids. Empty when no resolver is
 * registered or when none of the ids is in the vault.
 */
export function resolveFleetTargetsByIds(hostIds: readonly string[]): FleetTarget[] {
  if (!idResolver) return [];
  return idResolver(hostIds);
}

export function _resetFleetTargetResolverForTests(): void {
  resolver = undefined;
  idResolver = undefined;
}
