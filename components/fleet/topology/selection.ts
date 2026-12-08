/**
 * Reads a canvas selection as something the rollout composer can use.
 *
 * The composer needs two different things -- a target and a handful of
 * machines to canary -- and one box-selection gesture can contain either, both,
 * or neither. Reducing it here keeps the choice honest: a target is offered
 * only when exactly one container is selected, because picking between `prod`
 * and `prod/web` on the operator's behalf would aim a rollout at the wrong
 * machines.
 */

export type SelectedTopologyNode = {
  kind: 'group' | 'cluster' | 'host' | 'subnet' | 'proxy';
  hostId?: string;
  groupPath?: string;
  clusterId?: string;
};

export type TopologySelection = {
  /** Selected machines, in canvas order, without repeats. */
  hostIds: string[];
  /** The single selected group, or null when the choice is not unambiguous. */
  groupPath: string | null;
  /** How many groups are selected, so the toolbar can say why it will not choose. */
  groupCount: number;
  /** The single selected cluster, or null when the choice is not unambiguous. */
  clusterId: string | null;
  /** How many clusters are selected. */
  clusterCount: number;
};

/**
 * A shared reference rather than a fresh literal: React Flow reports an empty
 * selection on every pane click, and a new object each time would re-render the
 * toolbar for a change that did not happen.
 */
export const EMPTY_TOPOLOGY_SELECTION: TopologySelection = {
  hostIds: [],
  groupPath: null,
  groupCount: 0,
  clusterId: null,
  clusterCount: 0,
};

/**
 * What a selection can be aimed at.
 *
 * A group and a cluster are both release targets, but they are different
 * things, so the choice is carried rather than flattened into a path. A box of
 * machines is the third kind: not a rule the vault holds, but a list the
 * operator drew on the canvas.
 */
export type TopologyTarget =
  | { kind: 'group'; groupPath: string }
  | { kind: 'cluster'; clusterId: string }
  | { kind: 'hosts'; hostIds: string[] };

export function topologySelectionOf(nodes: readonly SelectedTopologyNode[]): TopologySelection {
  const hostIds: string[] = [];
  const seenHosts = new Set<string>();
  const groupPaths: string[] = [];
  const clusterIds: string[] = [];

  for (const node of nodes) {
    // Subnets and proxies are decoration: nothing in the composer can be aimed
    // at them, so they neither count as a target nor dilute one.
    if (node.kind === 'host') {
      // A machine is drawn once however many clusters it belongs to, but a box
      // selection can still name it twice; the composer wants it once.
      if (node.hostId && !seenHosts.has(node.hostId)) {
        seenHosts.add(node.hostId);
        hostIds.push(node.hostId);
      }
      continue;
    }
    if (node.kind === 'group' && node.groupPath) groupPaths.push(node.groupPath);
    if (node.kind === 'cluster' && node.clusterId) clusterIds.push(node.clusterId);
  }

  if (!hostIds.length && !groupPaths.length && !clusterIds.length) return EMPTY_TOPOLOGY_SELECTION;
  return {
    hostIds,
    groupPath: groupPaths.length === 1 ? groupPaths[0] : null,
    groupCount: groupPaths.length,
    clusterId: clusterIds.length === 1 ? clusterIds[0] : null,
    clusterCount: clusterIds.length,
  };
}

/**
 * The one thing a selection points at, when it points at exactly one thing.
 *
 * A group wins over a cluster only when the cluster was not picked: asking for
 * two different targets at once is a question the composer cannot answer
 * without guessing.
 */
export function topologyTargetOf(selection: TopologySelection): TopologyTarget | null {
  if (selection.groupCount === 1 && selection.clusterCount === 0 && selection.groupPath) {
    return { kind: 'group', groupPath: selection.groupPath };
  }
  if (selection.clusterCount === 1 && selection.groupCount === 0 && selection.clusterId) {
    return { kind: 'cluster', clusterId: selection.clusterId };
  }
  return null;
}
