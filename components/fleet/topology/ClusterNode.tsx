import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { ChevronDown, ChevronRight, Layers } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import { setTopologyClusterCollapsed } from '../../../application/state/fleetTopologyStore';
import type { ClusterFlowNode } from './toFlowGraph';

const handleClass = '!h-1.5 !w-1.5 !border-0 !bg-border';

/**
 * A cluster: a named subset of a group, drawn as a box inside that group.
 *
 * A machine in two clusters is drawn once in each box, so the box says which
 * copy is which -- and the copies are the same machine, which the cluster's
 * name on the node says out loud.
 *
 * Its members are real React Flow children, so collapsing works by the canvas
 * dropping them rather than by this node hiding anything. The toggle writes
 * straight to the topology store, like the group container's.
 */
export function ClusterNode({ data, selected }: NodeProps<ClusterFlowNode>) {
  const { t } = useI18n();

  return (
    <div
      data-testid="fleet-topology-node"
      data-node-kind="cluster"
      data-cluster-id={data.clusterId}
      className={`h-full w-full rounded-md border bg-card/80 transition-colors ${
        selected ? 'border-blue-500 ring-1 ring-blue-500/40' : 'border-border/80'
      }`}
    >
      <Handle type="target" position={Position.Top} className={handleClass} />
      <div className="flex items-center gap-1 px-1.5 pt-1">
        <button
          type="button"
          data-testid="fleet-topology-collapse"
          aria-label={t('vault.fleet.topology.collapseCluster')}
          aria-expanded={!data.collapsed}
          onClick={() => setTopologyClusterCollapsed(data.clusterId, !data.collapsed)}
          className="-m-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {data.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        </button>
        <Layers size={11} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground">
          {data.label}
        </span>
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {t('vault.fleet.topology.memberCount', { count: data.memberCount })}
        </span>
      </div>
      <Handle type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

export default ClusterNode;
