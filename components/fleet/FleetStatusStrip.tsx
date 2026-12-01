/**
 * The strip under the canvas: what the operator is looking at, what is
 * running, and where the history is.
 *
 * It is one line and it is always there, because a rollout that is still
 * walking has to stay visible while the drawer is closed.
 */

import React from 'react';
import { ChevronDown, ChevronUp, Loader2 } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';

export interface FleetLiveRun {
  title: string;
  done: number;
  total: number;
}

export interface FleetStatusStripProps {
  hostCount: number;
  clusterCount: number;
  tagCount: number;
  liveRun: FleetLiveRun | null;
  historyOpen: boolean;
  onToggleHistory: () => void;
}

export function FleetStatusStrip({
  hostCount,
  clusterCount,
  tagCount,
  liveRun,
  historyOpen,
  onToggleHistory,
}: FleetStatusStripProps) {
  const { t } = useI18n();

  return (
    <div
      className="flex items-center gap-3 border-t border-border/60 px-4 py-1.5 text-[11px] text-muted-foreground"
      data-testid="fleet-status-strip"
    >
      <span>{t('vault.fleet.statusStrip.hosts', { count: String(hostCount) })}</span>
      <span>{t('vault.fleet.statusStrip.clusters', { count: String(clusterCount) })}</span>
      <span>{t('vault.fleet.statusStrip.tags', { count: String(tagCount) })}</span>
      <div className="flex-1" />
      {liveRun ? (
        <span className="flex items-center gap-1 text-blue-500" data-testid="fleet-live-run">
          <Loader2 size={11} className="animate-spin" />
          <span className="max-w-[16rem] truncate">{liveRun.title}</span>
          <span>{liveRun.done}/{liveRun.total}</span>
        </span>
      ) : null}
      <button
        type="button"
        data-testid="fleet-history-toggle"
        aria-expanded={historyOpen}
        onClick={onToggleHistory}
        className="flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 hover:bg-muted/60"
      >
        {t('vault.fleet.statusStrip.history')}
        {historyOpen ? <ChevronUp size={11} /> : <ChevronDown size={11} />}
      </button>
    </div>
  );
}

export default FleetStatusStrip;
