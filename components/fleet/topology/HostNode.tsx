import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { AlertTriangle } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import { STATUS_DOT, STATUS_TONE } from '../fleetStatusTone';
import type { HostFlowNode } from './toFlowGraph';

const handleClass = '!h-1.5 !w-1.5 !border-0 !bg-border';

/**
 * One machine on the topology. The status dot follows the same run store the
 * member list and the history follow, so a rollout in flight is visible here
 * without the canvas asking anything of the scheduler.
 */
export function HostNode({ data, selected, dragging }: NodeProps<HostFlowNode>) {
  const { t } = useI18n();

  return (
    <div
      data-testid="fleet-topology-node"
      data-node-kind="host"
      data-host-id={data.hostId}
      className={`h-full w-full rounded-md border bg-background px-2 py-1.5 shadow-sm transition-colors ${
        selected ? 'border-blue-500 ring-1 ring-blue-500/40' : 'border-border/70'
      } ${dragging ? 'opacity-80' : ''}`}
    >
      <Handle type="target" position={Position.Top} className={handleClass} />
      <div className="flex items-center gap-1.5">
        <span
          className={`h-1.5 w-1.5 shrink-0 rounded-full ${
            data.status ? STATUS_DOT[data.status] : 'bg-muted-foreground/30'
          }`}
        />
        <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-foreground">
          {data.label}
        </span>
        {data.broken ? (
          <AlertTriangle
            size={11}
            className="shrink-0 text-amber-600"
            aria-label={t('vault.fleet.topology.brokenChain')}
          />
        ) : null}
        {data.pinned ? (
          <span className="shrink-0 text-[9px] text-muted-foreground" title={t('vault.fleet.topology.pinnedHint')}>
            *
          </span>
        ) : null}
      </div>
      <div className="mt-0.5 flex items-baseline gap-1.5">
        <span className="min-w-0 flex-1 truncate font-mono text-[10px] text-muted-foreground">
          {data.address ?? data.groupPath}
        </span>
        {data.status ? (
          <span className={`shrink-0 text-[9px] ${STATUS_TONE[data.status]}`}>
            {t(`vault.fleet.status.${data.status}`)}
          </span>
        ) : null}
      </div>
      <Handle type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

export default HostNode;
