/**
 * A cluster as the fleet picture draws it.
 *
 * A stored cluster names the machines it holds; the vault decides which of them
 * are still members. This module turns that stored list into the thing the
 * topology draws: a named box, inside its group, holding the machines that are
 * really in it.
 *
 * Clusters may overlap, so one machine can be in several boxes. The picture is
 * therefore drawn per membership: the machine appears once per cluster it
 * belongs to, and each copy says which cluster it is the copy of.
 */

import { listClusters, resolveCluster } from './fleetCluster';
import type { GroupConfig, Host } from './models';

export interface FleetClusterRegion {
  /** The stored cluster id; unique per vault. */
  clusterId: string;
  /** The operator's name for it. */
  name: string;
  /** The group that owns the cluster -- the container it is drawn inside. */
  groupPath: string;
  /** The machines that are still members: they exist and are still in the group. */
  hostIds: string[];
  /** Stored members the vault no longer has. */
  missingHostIds: string[];
  /** Stored members that exist but have moved out of the group. */
  outOfGroupHostIds: string[];
}

/**
 * Every cluster of every group, resolved against the vault.
 *
 * The order is the vault's own -- groups in the order they are stored, clusters
 * in the order they sit in their group -- so a picture built from it is stable
 * between renders and between two clients looking at the same vault.
 */
export function clusterRegions(
  groupConfigs: readonly GroupConfig[],
  hosts: readonly Host[],
): FleetClusterRegion[] {
  const regions: FleetClusterRegion[] = [];
  for (const config of groupConfigs) {
    for (const cluster of listClusters(config)) {
      const resolved = resolveCluster(cluster, config.path, [...hosts]);
      regions.push({
        clusterId: cluster.id,
        name: cluster.name,
        groupPath: config.path,
        hostIds: resolved.hostIds,
        missingHostIds: resolved.missingHostIds,
        outOfGroupHostIds: resolved.outOfGroupHostIds,
      });
    }
  }
  return regions;
}

/**
 * The clusters each machine belongs to.
 *
 * Only real memberships are listed: a stored member that has drifted out of
 * the group is not in any cluster, so it keeps being drawn as a plain machine
 * of its own group instead of vanishing into a box that no longer holds it.
 */
export function clusterMemberships(
  regions: readonly FleetClusterRegion[],
): Map<string, FleetClusterRegion[]> {
  const byHost = new Map<string, FleetClusterRegion[]>();
  for (const region of regions) {
    for (const hostId of region.hostIds) {
      const memberships = byHost.get(hostId);
      if (memberships) memberships.push(region);
      else byHost.set(hostId, [region]);
    }
  }
  return byHost;
}
