import React from 'react';
import { Handle, Position, type NodeProps } from '@xyflow/react';
import { AlertTriangle } from 'lucide-react';

import { useI18n } from '../../../application/i18n/I18nProvider';
import { tagColor } from '../../../domain/fleetTagColor';
import { STATUS_DOT, STATUS_TONE } from '../fleetStatusTone';
import type { HostFlowNode } from './toFlowGraph';

const handleClass = '!h-1.5 !w-1.5 !border-0 !bg-border';

/** How many tag pills fit on a card before the rest becomes a count. */
const MAX_TAG_PILLS = 3;

/**
 * One machine on the topology. The status dot follows the same run store the
 * member list and the history follow, so a rollout in flight is visible here
 * without the canvas asking anything of the scheduler.
 *
 * The card is the mockup's: a colour bar down the left edge for the clusters
 * the machine belongs to, a dot for the last rollout outcome, the name, the
 * address, and the labels it carries. A machine in two clusters gets two
 * segments, so the bar says which memberships it has without a word.
 */
export function HostNode({ data, selected, dragging }: NodeProps<HostFlowNode>) {
  const { t } = useI18n();
  const tags = data.tags;
  const shown = tags.slice(0, MAX_TAG_PILLS);
  const hidden = tags.length - shown.length;

  return (
    <div
      data-testid="fleet-topology-node"
      data-node-kind="host"
      data-host-id={data.hostId}
      className={`relative h-full w-full overflow-hidden rounded-[7px] border bg-card pl-[10px] pr-2 py-1.5 shadow-sm transition-colors ${
        selected ? 'border-blue-500 ring-1 ring-blue-500/40' : 'border-border/70'
      } ${dragging ? 'opacity-80' : ''}`}
    >
      {data.clusters.length ? (
        <span
          className="absolute inset-y-0 left-0 flex w-[3px] flex-col overflow-hidden"
          data-testid="fleet-topology-cluster-bar"
        >
          {data.clusters.map(cluster => (
            <span key={cluster.clusterId} className="block flex-1" style={{ backgroundColor: cluster.color }} />
          ))}
        </span>
      ) : null}

      <Handle type="target" position={Position.Top} className={handleClass} />

      <div className="flex items-center gap-1.5">
        <span
          className={`h-[7px] w-[7px] shrink-0 rounded-full ${
            data.status ? STATUS_DOT[data.status] : 'bg-muted-foreground/30'
          }`}
          title={data.status ? t(`vault.fleet.status.${data.status}`) : undefined}
        />
        <span className="min-w-0 flex-1 truncate text-[11.5px] font-semibold text-foreground">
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
          <span
            className="shrink-0 text-[9px] text-muted-foreground"
            title={t('vault.fleet.topology.pinnedHint')}
          >
            *
          </span>
        ) : null}
      </div>

      <div className="mt-0.5 truncate font-mono text-[10px] text-muted-foreground">
        {data.address ?? data.groupPath}
      </div>

      <div className="mt-1 flex items-center gap-1 overflow-hidden">
        {shown.map(tag => (
          <span
            key={tag}
            data-testid="fleet-topology-tag"
            title={tag}
            className="max-w-[76px] truncate rounded-full border px-[5px] text-[9px] leading-[15px]"
            style={{ color: tagColor(tag), borderColor: tagColor(tag) }}
          >
            {tag}
          </span>
        ))}
        {hidden > 0 ? (
          <span className="shrink-0 text-[9px] text-muted-foreground">+{hidden}</span>
        ) : null}
        {!shown.length && data.status ? (
          <span className={`truncate text-[9px] ${STATUS_TONE[data.status]}`}>
            {t(`vault.fleet.status.${data.status}`)}
          </span>
        ) : null}
      </div>

      <Handle type="source" position={Position.Bottom} className={handleClass} />
    </div>
  );
}

export default HostNode;
