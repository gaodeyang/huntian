import type { GroupConfig, GroupNode, Host, ProxyConfig, ProxyProfile } from './models';
import { buildHostGroupTree, collectGroupTreePaths } from './hostGroupTree';
import { inferIpv4Subnet } from './ipSubnet';
import { collectVaultJumpGraphIssues } from './vaultJumpGraph';

export type TopologyNodeKind = 'group' | 'host' | 'subnet' | 'proxy';

export type TopologyNode = {
  id: string;
  kind: TopologyNodeKind;
  label: string;
  /**
   * Container this node sits in. Only groups nest. Subnets and proxies stay at
   * the root on purpose: a /24 or an egress proxy that crosses group boundaries
   * is exactly what an operator needs to see, and nesting it would hide that.
   */
  parentId?: string;
  hostId?: string;
  groupPath?: string;
  address?: string;
  subnet?: string;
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
};

export type BuildFleetTopologyInput = {
  hosts: Host[];
  customGroups: string[];
  groupConfigs?: GroupConfig[];
  proxyProfiles?: ProxyProfile[];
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
 * - `contains`      group container -> host, from `host.group`
 * - `jumps-through` host -> each hop of `host.hostChain.hostIds`, one edge per hop
 * - `via-proxy`     host -> shared proxy egress, from the effective proxy config
 * - `same-subnet`   host -> the /24 inferred from its IPv4 hostname
 *
 * Group nesting is carried by `parentId`, not by a `contains` edge, so the
 * layout can treat groups as compound parents without a second source of truth.
 */
export function buildFleetTopology({
  hosts,
  customGroups,
  groupConfigs = [],
  proxyProfiles = [],
  resolveEffectiveHost = identity,
}: BuildFleetTopologyInput): FleetTopology {
  const groupNodes: TopologyNode[] = [];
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

  for (const host of resolvedHosts) {
    const hostNodeId = topologyHostId(host.id);
    const declaredGroup = host.group?.trim();
    const groupPath = declaredGroup && knownGroupPaths.has(declaredGroup) ? declaredGroup : undefined;

    hostNodes.push({
      id: hostNodeId,
      kind: 'host',
      label: host.label?.trim() || host.hostname?.trim() || host.id,
      hostId: host.id,
      ...(groupPath ? { parentId: topologyGroupId(groupPath), groupPath } : {}),
      ...(host.hostname ? { address: host.hostname } : {}),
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
    // `hostIds` is ordered closest-to-client first, so the target reaches its
    // nearest bastion last: reverse the chain to walk outward from the target.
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
  };
}
