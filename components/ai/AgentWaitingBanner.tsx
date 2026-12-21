import { CirclePause, LocateFixed } from 'lucide-react';
import React, { useEffect, useState } from 'react';
import type { useAgentLivePhase } from '../../application/state/agentWaitingState';
import { useI18n } from '../../application/i18n/I18nProvider';

interface AgentWaitingBannerProps {
  kind: 'approval' | 'input';
  startedAt?: number;
  count: number;
  onLocate: () => void;
}

function WaitTime({ startedAt }: { startedAt: number }) {
  const [now, setNow] = useState(Date.now);
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, []);
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  return (
    <time dateTime={`PT${seconds}S`} className="shrink-0 tabular-nums">
      {Math.floor(seconds / 60)}:{String(seconds % 60).padStart(2, '0')}
    </time>
  );
}

export function AgentPhaseBanner({ phase, target }: {
  phase: NonNullable<ReturnType<typeof useAgentLivePhase>>;
  target?: string;
}) {
  const { t } = useI18n();
  return (
    <div className="mx-3 flex items-center gap-2 py-1.5 text-xs text-muted-foreground">
      <span role="status" className="min-w-0 truncate">
        {t(`ai.phase.${phase.kind}`)}
        {phase.toolName && ` · ${phase.toolName}`}
        {target && ` · ${target}`}
        {phase.count && phase.count > 1 ? ` (${phase.count})` : null}
      </span>
      <WaitTime key={phase.startedAt} startedAt={phase.startedAt} />
    </div>
  );
}

/** The timer is a display only. Never extend an approval deadline on a tick or a jump. */
export function AgentWaitingBanner({ kind, startedAt, count, onLocate }: AgentWaitingBannerProps) {
  const { t } = useI18n();
  return (
    <div className="mx-3 my-1.5 flex shrink-0 flex-wrap items-center gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-foreground">
      <CirclePause size={16} aria-hidden className="shrink-0 text-amber-700 dark:text-amber-300" />
      <span role="status" className="font-medium">
        {t(kind === 'approval' ? 'ai.chat.waitApproval' : 'ai.chat.waitInput')}
        {count > 1 ? ` (${count})` : ''}
      </span>
      {startedAt != null && <WaitTime startedAt={startedAt} />}
      <button type="button" onClick={onLocate} className="ml-auto inline-flex items-center gap-1 rounded-md px-1 py-1 text-primary hover:underline">
        <LocateFixed size={14} aria-hidden />
        {t('ai.chat.locateRequest')}
      </button>
    </div>
  );
}
