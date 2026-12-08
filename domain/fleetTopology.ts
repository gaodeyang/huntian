import type { GroupConfig, GroupNode, Host, ProxyConfig, ProxyProfile } from './models';
import { buildHostGroupTree, collectGroupTreePaths } from './hostGroupTree';
import { clusterMemberships, clusterRegions, type FleetClusterRegion } from './fleetClusterRegion';
import { hostTags } from './fleetFilters';
import { paletteColor } from './fleetPalette';
import { sortedTags } from './fleetTagColor';
import { inferIpv4Subnet } from './ipSubnet';
import { collectVaultJumpGraphIssues } from './vaultJumpGraph';

export type TopologyNodeKind = 'group' | 'host' | 'subnet' | 'proxy';

export type TopologyNode = {
  id: string;
  kind: TopologyNodeKind;
  label: string;
  /**
   * Container this node sits in. Groups nest; a machine sits in the group the
   * vault says it is in.
   */
  parentId?: string;
  hostId?: string;
  groupPath?: string;
  address?: string;
  subnet?: string;
  /**
   * The clusters this machine belongs to, in the vault's order.
   *
   * A cluster is drawn as a region over the machines it holds rather than as a
   * box around them, so a machine in two clusters is drawn once and both
   * regions cross it.
   */
  clusterIds?: string[];
  /**
   * The tags the node carries.
   *
   * A machine carries its own labels and its groups', sorted. A group carries
   * its own, which the group header shows so a container says what it is for
   * without the operator having to open it.
   */
  tags?: string[];
};

/**
 * A cluster, as the picture draws it.
 *
 * A cluster is not a container: it is a translucent region laid over the
 * machines it holds, so two clusters can overlap and a machine can belong to
 * both without being drawn twice. A picture that shows a machine three times
 * reads as three machines.
 */
export type TopologyRegion = {
  id: string;
  kind: 'cluster';
  label: string;
  clusterId: string;
  /** The group that owns the cluster. */
  groupPath: string;
  /** The machines the region covers. */
  hostIds: string[];
  /** The region's colour: the same on every drawing, for the same cluster. */
  color: string;
};

export type TopologyEdgeKind = 'contains' | 'jumps-through' | 'via-proxy' | 'same-subnet';

export type TopologyEdge = {
  id: string;
  kind: TopologyEdgeKind;
  source: string;
  target: string;
};

export type TopologyIssueKind = 'jump-self' | 'jump-missing' | 'jump-protocol';

export type TopologyIssue = {
  key: string;
  hostId: string;
  relatedId: string;
  kind: TopologyIssueKind;
  message: string;
};

export type FleetTopology = {
  nodes: TopologyNode[];
  edges: TopologyEdge[];
  issues: TopologyIssue[];
  /** The clusters, as regions laid over the machines they hold. */
  regions: TopologyRegion[];
};

export type BuildFleetTopologyInput = {
  hosts: Host[];
  customGroups: string[];
  groupConfigs?: GroupConfig[];
  proxyProfiles?: ProxyProfile[];
  /**
   * The clusters, already resolved against the whole vault.
   *
   * Injected because a narrowed picture (a filter is on, a scope is chosen)
   * must still know whether a machine is really a member of a cluster: the
   * membership is a fact about the vault, not about what is on screen. When it
   * is left out the clusters are derived from `groupConfigs` and `hosts`.
   */
  clusters?: FleetClusterRegion[];
  /**
   * Resolves inherited group defaults the same way connecting does. Injected
   * rather than called here so this module never reads storage; the panel
   * passes an `applyGroupDefaults` closure.
   */
  resolveEffectiveHost?: (host: Host) => Host;
};

const identity = (host: Host): Host => host;

export const topologyGroupId = (groupPath: string): string => `group:${groupPath}`;
export const topologyHostId = (hostId: string): string => `host:${hostId}`;
export const topologyClusterId = (clusterId: string): string => `cluster:${clusterId}`;

function proxyEndpoint(config: ProxyConfig | undefined): { key: string; label: string } | null {
  if (!config) return null;
  if (config.type === 'command') {
    const command = config.command?.trim();
    if (!command) return null;
    return { key: `command:${command}`, label: command };
  }
  const host = config.host?.trim();
  if (!host) return null;
  const port = Number.isInteger(config.port) && config.port > 0 ? config.port : undefined;
  const address = port === undefined ? host : `${host}:${port}`;
  return { key: `${config.type}://${address}`, label: `${config.type} ${address}` };
}

/**
 * Derive the network topology from vault data alone: every node and every edge
 * traces back to a stored field. Nothing here probes the network, so what the
 * graph shows is what the operator already told Huntian.
 *
 * Edges:
 * - `contains`       group container -> host, from `host.group`
 * - `jumps-through`  host -> each hop of `host.hostChain.hostIds`, one edge per hop
 * - `via-proxy`      host -> shared proxy egress, from the effective proxy config
 * - `same-subnet`    host -> the /24 inferred from its IPv4 hostname
 *
 * Group nesting is carried by `parentId`, not by a `contains` edge, so the
 * layout can treat groups as compound parents without a second source of truth.
 *
 * A cluster is a region over the machines it holds, not a box around them: a
 * machine in two clusters is one card with two memberships, and the two regions
 * cross it. The network edges -- jump chains, proxy egresses, subnets -- hang
 * off that one card, so the picture of the network is not repeated per cluster.
 */
export function buildFleetTopology({
  hosts,
  customGroups,
  groupConfigs = [],
  proxyProfiles = [],
  clusters,
  resolveEffectiveHost = identity,
}: BuildFleetTopologyInput): FleetTopology {
  const groupNodes: TopologyNode[] = [];
  const hostNodes: TopologyNode[] = [];
  const subnetNodes: TopologyNode[] = [];
  const proxyNodes: TopologyNode[] = [];
  const regionNodes: TopologyRegion[] = [];
  const edges: TopologyEdge[] = [];

  const { groupTree } = buildHostGroupTree(hosts, customGroups, groupConfigs);
  const knownGroupPaths = new Set(collectGroupTreePaths(groupTree));
  const groupConfigByPath = new Map(groupConfigs.map(config => [config.path, config]));

  const walkGroups = (groupNodesAtLevel: GroupNode[], parentPath?: string) => {
    for (const group of groupNodesAtLevel) {
      const groupTags = groupConfigByPath.get(group.path)?.tags ?? [];
      groupNodes.push({
        id: topologyGroupId(group.path),
        kind: 'group',
        label: group.name,
        groupPath: group.path,
        ...(parentPath ? { parentId: topologyGroupId(parentPath) } : {}),
        ...(groupTags.length ? { tags: [...groupTags].sort((a, b) => a.localeCompare(b)) } : {}),
      });
      walkGroups(Object.values(group.children), group.path);
    }
  };
  walkGroups(groupTree);

  const resolvedHosts = hosts.map((host) => resolveEffectiveHost(host));
  const resolvedById = new Map(resolvedHosts.map((host) => [host.id, host]));
  const profilesById = new Map(proxyProfiles.map((profile) => [profile.id, profile]));
  const proxyNodesByKey = new Map<string, TopologyNode>();
  const subnetMembers = new Map<string, string[]>();

  // A cluster is only drawn when its group is on screen: a region with nowhere
  // to sit would be a floating label, and the cluster of a group the operator
  // has filtered away is not what they asked to see.
  const regions = (clusters ?? clusterRegions(groupConfigs, resolvedHosts))
    .filter(region => knownGroupPaths.has(region.groupPath));
  const visibleHostIds = new Set(resolvedHosts.map((host) => host.id));
  const drawnRegions = regions.filter(region =>
    region.hostIds.some(hostId => visibleHostIds.has(hostId)),
  );
  const memberships = clusterMemberships(drawnRegions);

  for (const region of drawnRegions) {
    regionNodes.push({
      id: topologyClusterId(region.clusterId),
      kind: 'cluster',
      label: region.name,
      clusterId: region.clusterId,
      groupPath: region.groupPath,
      hostIds: region.hostIds.filter(hostId => visibleHostIds.has(hostId)),
      color: paletteColor(region.name),
    });
  }

  for (const host of resolvedHosts) {
    const declaredGroup = host.group?.trim();
    const groupPath = declaredGroup && knownGroupPaths.has(declaredGroup) ? declaredGroup : undefined;
    const label = host.label?.trim() || host.hostname?.trim() || host.id;
    const address = host.hostname ? { address: host.hostname } : {};
    const tags = sortedTags(hostTags(host, groupConfigs));
    const tagField = tags.length ? { tags } : {};

    const hostRegions = memberships.get(host.id) ?? [];
    const clusterIds = hostRegions.map((region) => region.clusterId);

    // One card per machine, whatever the machine belongs to. Its cluster
    // memberships ride along on the card, and the regions are drawn over it.
    const hostNodeId = topologyHostId(host.id);
    hostNodes.push({
      id: hostNodeId,
      kind: 'host',
      label,
      hostId: host.id,
      ...(groupPath ? { parentId: topologyGroupId(groupPath), groupPath } : {}),
      ...(clusterIds.length ? { clusterIds } : {}),
      ...address,
      ...tagField,
    });

    if (groupPath) {
      const groupNodeId = topologyGroupId(groupPath);
      edges.push({
        id: `contains:${groupNodeId}->${hostNodeId}`,
        kind: 'contains',
        source: groupNodeId,
        target: hostNodeId,
      });
    }

    const subnet = inferIpv4Subnet(host.hostname);
    if (subnet) {
      const members = subnetMembers.get(subnet);
      if (members) members.push(hostNodeId);
      else subnetMembers.set(subnet, [hostNodeId]);
    }

    const endpoint = proxyEndpoint(
      host.proxyConfig ?? profilesById.get(host.proxyProfileId ?? '')?.config,
    );
    if (endpoint) {
      let proxyNode = proxyNodesByKey.get(endpoint.key);
      if (!proxyNode) {
        proxyNode = {
          id: `proxy:${endpoint.key}`,
          kind: 'proxy',
          label: endpoint.label,
        };
        proxyNodesByKey.set(endpoint.key, proxyNode);
        proxyNodes.push(proxyNode);
      }
      edges.push({
        id: `via-proxy:${hostNodeId}->${proxyNode.id}`,
        kind: 'via-proxy',
        source: hostNodeId,
        target: proxyNode.id,
      });
    }
  }

  for (const host of resolvedHosts) {
    // `hostIds` is the dial order -- the client goes through the first hop
    // first and reaches the target through the last -- so walking outward from
    // the target means walking the hops backwards.
    const hops = [host.id, ...(host.hostChain?.hostIds ?? []).slice().reverse()];
    for (let index = 0; index + 1 < hops.length; index += 1) {
      const source = hops[index];
      const target = hops[index + 1];
      if (source === target) continue;
      if (!resolvedById.has(source) || !resolvedById.has(target)) continue;
      edges.push({
        id: `jumps-through:${topologyHostId(source)}->${topologyHostId(target)}`,
        kind: 'jumps-through',
        source: topologyHostId(source),
        target: topologyHostId(target),
      });
    }
  }

  for (const [subnet, members] of subnetMembers) {
    // A subnet holding one machine is not a relationship, only noise.
    if (members.length < 2) continue;
    const subnetNodeId = `subnet:${subnet}`;
    subnetNodes.push({ id: subnetNodeId, kind: 'subnet', label: subnet, subnet });
    for (const member of members) {
      edges.push({
        id: `same-subnet:${member}->${subnetNodeId}`,
        kind: 'same-subnet',
        source: member,
        target: subnetNodeId,
      });
    }
  }

  const issues: TopologyIssue[] = [...collectVaultJumpGraphIssues(resolvedHosts).values()]
    .map((issue): TopologyIssue => ({
      key: issue.key,
      hostId: issue.targetId,
      relatedId: issue.jumpHostId,
      kind: `jump-${issue.kind}`,
      message: issue.error,
    }));

  return {
    nodes: [...groupNodes, ...hostNodes, ...subnetNodes, ...proxyNodes],
    edges,
    issues,
    regions: regionNodes,
  };
}
