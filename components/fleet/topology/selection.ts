/**
 * Reads a canvas selection as something the rollout composer can use.
 *
 * The composer needs two different things -- a group to target and a handful of
 * machines to canary -- and one box-selection gesture can contain either, both,
 * or neither. Reducing it here keeps the choice honest: a target group is
 * offered only when exactly one container is selected, because picking between
 * `prod` and `prod/web` on the operator's behalf would aim a rollout at the
 * wrong machines.
 */

export type SelectedTopologyNode = {
  kind: 'group' | 'host' | 'subnet' | 'proxy';
  hostId?: string;
  groupPath?: string;
};

export type TopologySelection = {
  /** Selected machines, in canvas order. */
  hostIds: string[];
  /** The single selected container, or null when the choice is not unambiguous. */
  groupPath: string | null;
  /** How many containers are selected, so the toolbar can say why it will not choose. */
  groupCount: number;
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
};

export function topologySelectionOf(nodes: readonly SelectedTopologyNode[]): TopologySelection {
  const hostIds: string[] = [];
  const groupPaths: string[] = [];

  for (const node of nodes) {
    // Subnets and proxies are decoration: nothing in the composer can be aimed
    // at them, so they neither count as a target nor dilute one.
    if (node.kind === 'host') {
      if (node.hostId) hostIds.push(node.hostId);
      continue;
    }
    if (node.kind === 'group' && node.groupPath) groupPaths.push(node.groupPath);
  }

  if (!hostIds.length && !groupPaths.length) return EMPTY_TOPOLOGY_SELECTION;
  return {
    hostIds,
    groupPath: groupPaths.length === 1 ? groupPaths[0] : null,
    groupCount: groupPaths.length,
  };
}
