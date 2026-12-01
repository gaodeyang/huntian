import type { GroupCluster, GroupConfig, Host } from './models';
import { hostMatchesGroupPath } from './selectHostSelection';

/**
 * A cluster resolved against the vault.
 *
 * A cluster stores the machines it names; the vault decides which of them are
 * still members. A machine that was deleted is `missing`, and a machine that
 * moved to another group is `outOfGroup` — both are reported rather than
 * dropped, because a membership that silently disappears is how a release
 * ends up running against a different set of machines than the operator saw.
 */
export interface ResolvedCluster {
  cluster: GroupCluster;
  /** The group that owns the cluster. */
  groupPath: string;
  /** Stored members that still exist and still belong to the group. */
  hostIds: string[];
  /** Stored members the vault no longer has. */
  missingHostIds: string[];
  /** Stored members that exist but have moved out of the group. */
  outOfGroupHostIds: string[];
}

/**
 * The clusters of one group, in stored order.
 *
 * Stored cluster data is untrusted input — it comes out of the vault file and
 * can be hand-edited or imported from another client — so every field is
 * checked before it is used.
 */
export function listClusters(groupConfig: GroupConfig | undefined): GroupCluster[] {
  const clusters = groupConfig?.clusters;
  if (!Array.isArray(clusters)) return [];
  const seen = new Set<string>();
  const out: GroupCluster[] = [];
  for (const raw of clusters) {
    const cluster = sanitizeCluster(raw);
    if (!cluster || seen.has(cluster.id)) continue;
    seen.add(cluster.id);
    out.push(cluster);
  }
  return out;
}

/** A stored cluster, or null when it is not a usable one. */
export function sanitizeCluster(raw: unknown): GroupCluster | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Partial<GroupCluster>;
  const id = typeof candidate.id === 'string' ? candidate.id.trim() : '';
  if (!id) return null;
  const name = typeof candidate.name === 'string' && candidate.name.trim()
    ? candidate.name.trim()
    : id;
  const hostIds = Array.isArray(candidate.hostIds)
    ? Array.from(new Set(
      candidate.hostIds
        .filter((value): value is string => typeof value === 'string')
        .map((value) => value.trim())
        .filter((value) => value.length > 0),
    ))
    : [];
  const notes = typeof candidate.notes === 'string' && candidate.notes.length > 0
    ? candidate.notes
    : undefined;
  return { id, name, hostIds, ...(notes ? { notes } : {}) };
}

/**
 * The machines of a cluster that are still members of it.
 *
 * "In the group" means what the vault tree means by it: the group's own
 * machines plus the ones in the groups nested under it.
 */
export function resolveCluster(
  cluster: GroupCluster,
  groupPath: string,
  hosts: Host[],
): ResolvedCluster {
  const byId = new Map(hosts.map((host) => [host.id, host]));
  const hostIds: string[] = [];
  const missingHostIds: string[] = [];
  const outOfGroupHostIds: string[] = [];
  for (const id of cluster.hostIds) {
    const host = byId.get(id);
    if (!host) {
      missingHostIds.push(id);
      continue;
    }
    if (!hostMatchesGroupPath(host, groupPath)) {
      outOfGroupHostIds.push(id);
      continue;
    }
    hostIds.push(id);
  }
  return { cluster, groupPath, hostIds, missingHostIds, outOfGroupHostIds };
}

/** Every cluster of every group, resolved. */
export function resolveClusters(groupConfigs: GroupConfig[], hosts: Host[]): ResolvedCluster[] {
  const resolved: ResolvedCluster[] = [];
  for (const config of groupConfigs) {
    for (const cluster of listClusters(config)) {
      resolved.push(resolveCluster(cluster, config.path, hosts));
    }
  }
  return resolved;
}

/** The cluster with this id, and the group that owns it. */
export function findCluster(
  groupConfigs: GroupConfig[],
  clusterId: string,
): { groupConfig: GroupConfig; cluster: GroupCluster } | undefined {
  for (const config of groupConfigs) {
    for (const cluster of listClusters(config)) {
      if (cluster.id === clusterId) return { groupConfig: config, cluster };
    }
  }
  return undefined;
}

/** The group config with the cluster added or replaced, keeping its position. */
export function withCluster(groupConfig: GroupConfig, cluster: GroupCluster): GroupConfig {
  const clusters = listClusters(groupConfig);
  const index = clusters.findIndex((existing) => existing.id === cluster.id);
  if (index >= 0) {
    const next = [...clusters];
    next[index] = cluster;
    return { ...groupConfig, clusters: next };
  }
  return { ...groupConfig, clusters: [...clusters, cluster] };
}

/** The group config with the cluster removed. */
export function withoutCluster(groupConfig: GroupConfig, clusterId: string): GroupConfig {
  const clusters = listClusters(groupConfig).filter((cluster) => cluster.id !== clusterId);
  if (clusters.length === 0) {
    const { clusters: _dropped, ...rest } = groupConfig;
    return rest;
  }
  return { ...groupConfig, clusters };
}

/**
 * The group config with the cluster's membership replaced.
 *
 * Machines that are not in the group are refused here rather than stored: a
 * cluster is a subset of its group, and a membership that contradicts that
 * would resolve to nothing on the next read.
 */
export function withClusterHosts(
  groupConfig: GroupConfig,
  clusterId: string,
  hostIds: string[],
  hosts: Host[],
): GroupConfig {
  const cluster = listClusters(groupConfig).find((existing) => existing.id === clusterId);
  if (!cluster) return groupConfig;
  const allowed = new Set(
    hosts
      .filter((host) => hostMatchesGroupPath(host, groupConfig.path))
      .map((host) => host.id),
  );
  const members = Array.from(new Set(hostIds)).filter((id) => allowed.has(id));
  return withCluster(groupConfig, { ...cluster, hostIds: members });
}

/** A new cluster id. */
export function newClusterId(): string {
  return `cluster_${crypto.randomUUID()}`;
}
