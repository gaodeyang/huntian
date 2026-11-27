/**
 * Fleet target resolution: a group path → the machines in it.
 *
 * The vault owns the host list, so the app registers the resolver once
 * (AppSideEffects) and the harness reads it from here. The harness never
 * reaches into the vault state itself, and the registry never holds
 * credentials — a target is a host id and a display name.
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

let resolver: FleetTargetResolver | undefined;

/** Registers the app-provided resolver; undefined clears it. */
export function setFleetTargetResolver(next: FleetTargetResolver | undefined): void {
  resolver = next;
}

export function getFleetTargetResolver(): FleetTargetResolver | undefined {
  return resolver;
}

/**
 * The targets of a group path. Empty when no resolver is registered (a
 * harness running outside the app) or when the group holds no hosts.
 */
export function resolveFleetTargets(group: string): FleetTarget[] {
  if (!resolver) return [];
  return resolver(group);
}

export function _resetFleetTargetResolverForTests(): void {
  resolver = undefined;
}
