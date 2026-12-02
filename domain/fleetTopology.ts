import type { GroupConfig, GroupNode, Host, ProxyConfig, ProxyProfile } from './models';
import { buildHostGroupTree, collectGroupTreePaths } from './hostGroupTree';
import { clusterMemberships, clusterRegions, type FleetClusterRegion } from './fleetClusterRegion';
import { hostTags } from './fleetFilters';
import { sortedTags } from './fleetTagColor';
import { inferIpv4Subnet } from './ipSubnet';
import { collectVaultJumpGraphIssues } from './vaultJumpGraph';

export type TopologyNodeKind = 'group' | 'cluster' | 'host' | 'subnet' | 'proxy';

export type TopologyNode = {
  id: string;
  kind: TopologyNodeKind;
  label: string;
  /**
   * Container this node sits in. Groups and clusters nest. Subnets and proxies
   * stay at the root on purpose: a /24 or an egress proxy that crosses group
   * boundaries is exactly what an operator needs to see, and nesting it would
   * hide that.
   */
  parentId?: string;
  hostId?: string;
  groupPath?: string;
  address?: string;
  subnet?: string;
  /** The cluster this node belongs to, when the node is a cluster's copy. */
  clusterId?: string;
  /** The cluster's name, so a copy says which copy it is. */
  clusterName?: string;
  /**
   * The tags the machine carries, its own and its groups', sorted.
   *
   * The picture answers "which of these machines are behind, and how are they
   * labelled" without leaving the view, so the labels have to be on the node.
   */
  tags?: string[];
};

export type TopologyEdgeKind = 'contains' | 'cluster-member' | 'jumps-through' | 'via-proxy' | 'same-subnet';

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

/**
 * The node id of one machine's copy inside one cluster.
 *
 * A machine in two clusters is drawn twice, so its two nodes need two ids --
 * and the id has to name the cluster, or a hand placement made for one copy
 * would move the other.
 */
export const topologyClusterHostId = (hostId: string, clusterId: string): string =>
  `host:${hostId}@${clusterId}`;

/** The node ids one machine is drawn under, one per cluster it belongs to. */
export function topologyHostNodeIds(
  hostId: string,
  clusterIds: readonly string[] = [],
): string[] {
  return clusterIds.map(clusterId => topologyClusterHostId(hostId, clusterId));
}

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
 * - `cluster-member` cluster container -> the host's copy inside it
 * - `jumps-through`  host -> each hop of `host.hostChain.hostIds`, one edge per hop
 * - `via-proxy`      host -> shared proxy egress, from the effective proxy config
 * - `same-subnet`    host -> the /24 inferred from its IPv4 hostname
 *
 * Group nesting is carried by `parentId`, not by a `contains` edge, so the
 * layout can treat groups as compound parents without a second source of truth.
 *
 * A cluster is a container drawn inside its group, and the picture is drawn per
 * membership: a machine in two clusters is drawn twice, once in each box. It is
 * *not* also drawn loose in its group, because a picture that shows a machine
 * three times reads as three machines. The network edges -- jump chains, proxy
 * egresses, subnets -- are drawn between the first copy of each machine, so the
 * picture of the network is not repeated once per cluster.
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
  const clusterNodes: TopologyNode[] = [];
  const hostNodes: TopologyNode[] = [];
  const subnetNodes: TopologyNode[] = [];
  const proxyNodes: TopologyNode[] = [];
  const edges: TopologyEdge[] = [];

  const { groupTree } = buildHostGroupTree(hosts, customGroups, groupConfigs);
  const knownGroupPaths = new Set(collectGroupTreePaths(groupTree));

  const walkGroups = (groupNodesAtLevel: GroupNode[], parentPath?: string) => {
    for (const group of groupNodesAtLevel) {
      groupNodes.push({
        id: topologyGroupId(group.path),
        kind: 'group',
        label: group.name,
        groupPath: group.path,
        ...(parentPath ? { parentId: topologyGroupId(parentPath) } : {}),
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

  // A cluster is only drawn when its group is on screen: a box with nowhere to
  // sit would be a floating label, and the cluster of a group the operator has
  // filtered away is not what they asked to see.
  const regions = (clusters ?? clusterRegions(groupConfigs, resolvedHosts))
    .filter(region => knownGroupPaths.has(region.groupPath));
  const visibleHostIds = new Set(resolvedHosts.map((host) => host.id));
  const drawnRegions = regions.filter(region =>
    region.hostIds.some(hostId => visibleHostIds.has(hostId)),
  );
  const memberships = clusterMemberships(drawnRegions);

  for (const region of drawnRegions) {
    clusterNodes.push({
      id: topologyClusterId(region.clusterId),
      kind: 'cluster',
      label: region.name,
      groupPath: region.groupPath,
      clusterId: region.clusterId,
      parentId: topologyGroupId(region.groupPath),
    });
  }

  // The node a machine's edges hang off: its loose copy when it has one, and
  // otherwise the first copy inside a cluster.
  const canonicalNodeId = new Map<string, string>();

  for (const host of resolvedHosts) {
    const declaredGroup = host.group?.trim();
    const groupPath = declaredGroup && knownGroupPaths.has(declaredGroup) ? declaredGroup : undefined;
    const label = host.label?.trim() || host.hostname?.trim() || host.id;
    const address = host.hostname ? { address: host.hostname } : {};
    const tags = sortedTags(hostTags(host, groupConfigs));
    const tagField = tags.length ? { tags } : {};

    const hostRegions = memberships.get(host.id) ?? [];

    if (!hostRegions.length) {
      // In no cluster: one node, in its group.
      const hostNodeId = topologyHostId(host.id);
      canonicalNodeId.set(host.id, hostNodeId);
      hostNodes.push({
        id: hostNodeId,
        kind: 'host',
        label,
        hostId: host.id,
        ...(groupPath ? { parentId: topologyGroupId(groupPath), groupPath } : {}),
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
    } else {
      // In one or more clusters: one copy per cluster, inside the cluster box.
      // The machine is not also drawn loose in its group -- a picture that shows
      // a machine three times reads as three machines.
      for (const region of hostRegions) {
        const hostNodeId = topologyClusterHostId(host.id, region.clusterId);
        if (!canonicalNodeId.has(host.id)) canonicalNodeId.set(host.id, hostNodeId);
        hostNodes.push({
          id: hostNodeId,
          kind: 'host',
          label,
          hostId: host.id,
          clusterId: region.clusterId,
          clusterName: region.name,
          parentId: topologyClusterId(region.clusterId),
          ...(groupPath ? { groupPath } : {}),
          ...address,
          ...tagField,
        });
        edges.push({
          id: `cluster-member:${topologyClusterId(region.clusterId)}->${hostNodeId}`,
          kind: 'cluster-member',
          source: topologyClusterId(region.clusterId),
          target: hostNodeId,
        });
      }
    }

    const hostNodeId = canonicalNodeId.get(host.id) ?? topologyHostId(host.id);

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
    // `hostIds` is ordered closest-to-client first, so the target reaches its
    // nearest bastion last: reverse the chain to walk outward from the target.
    const hops = [host.id, ...(host.hostChain?.hostIds ?? []).slice().reverse()];
    for (let index = 0; index + 1 < hops.length; index += 1) {
      const source = hops[index];
      const target = hops[index + 1];
      if (source === target) continue;
      if (!resolvedById.has(source) || !resolvedById.has(target)) continue;
      edges.push({
        id: `jumps-through:${canonicalNodeId.get(source)}->${canonicalNodeId.get(target)}`,
        kind: 'jumps-through',
        source: canonicalNodeId.get(source) ?? topologyHostId(source),
        target: canonicalNodeId.get(target) ?? topologyHostId(target),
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
    nodes: [...groupNodes, ...clusterNodes, ...hostNodes, ...subnetNodes, ...proxyNodes],
    edges,
    issues,
  };
}
