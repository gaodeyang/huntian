import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { ChevronDown, ChevronRight } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import { setTopologyGroupCollapsed } from '../../../application/state/fleetTopologyStore';
import type { GroupFlowNode } from './toFlowGraph';

const handleClass = '!h-1.5 !w-1.5 !border-0 !bg-border';

/**
 * A group container. Its members are real React Flow children, so collapsing
 * works by the canvas dropping them rather than by this node hiding anything.
 * The toggle writes straight to the topology store -- threading a callback
 * through `data` would mean putting a side effect into the pure graph mapper.
 */
export function GroupNode({ data, selected }: NodeProps<GroupFlowNode>) {
  const { t } = useI18n();

  return (
    <div
      data-testid="fleet-topology-node"
      data-node-kind="group"
      data-group-path={data.groupPath}
      className={`h-full w-full rounded-lg border border-dashed bg-muted/20 transition-colors ${
        selected ? 'border-blue-500' : 'border-border/70'
      }`}
    >
      <Handle type="target" position={Position.Top} className={handleClass} />
      <div className="flex items-center gap-1 px-2 pt-1.5">
        <button
          type="button"
          data-testid="fleet-topology-collapse"
          aria-label={t('vault.fleet.topology.collapse')}
          aria-expanded={!data.collapsed}
          onClick={() => setTopologyGroupCollapsed(data.groupPath, !data.collapsed)}
          className="-m-0.5 shrink-0 rounded p-0.5 text-muted-foreground hover:bg-accent hover:text-foreground"
        >
          {data.collapsed ? <ChevronRight size={12} /> : <ChevronDown size={12} />}
        </button>
        <span className="min-w-0 flex-1 truncate text-[11px] font-semibold text-foreground">
          {data.label}
        </span>
        <span className="shrink-0 text-[10px] text-muted-foreground">
          {t('vault.fleet.topology.hostCount', { count: data.hostCount })}
        </span>
      </div>
      <Handle type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

export default GroupNode;
