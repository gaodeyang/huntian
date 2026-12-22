/**
 * The live fleet rollout, in the chat that owns it.
 *
 * A dumb reader over `RolloutSnapshot`: every transition the scheduler makes
 * lands in the registry, the registry notifies `fleetRunsStore`, and this card
 * re-renders — so a rollout the model started and one the user composed in the
 * fleet panel look identical here, because they are the same run.
 *
 * The controls are callbacks, not registry calls. The point of that is the
 * audit trail: the panel, this card and the model's `fleet.rollout.*` tools all
 * funnel into `fleetRunsStore`'s verbs, so a pause reads the same in the audit
 * log whoever asked for it.
 */

import React, { useState } from 'react';
import { ChevronDown, ChevronRight, Pause, Play, Radar, Square, Undo2 } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { RolloutPhase, RolloutSnapshot } from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import type { FleetHostStatus } from '../../infrastructure/ai/harness/fleet/types';

/** The tone a phase or a host status is drawn in; shared by both badges. */
type Tone = 'neutral' | 'active' | 'good' | 'warn' | 'bad';

const TONE_CLASS: Record<Tone, string> = {
  neutral: 'bg-muted/60 text-muted-foreground',
  active: 'bg-blue-600/10 text-blue-600',
  good: 'bg-green-600/10 text-green-600',
  warn: 'bg-amber-600/10 text-amber-600',
  bad: 'bg-red-600/10 text-red-600',
};

const PHASE_TONE: Record<RolloutPhase, Tone> = {
  running: 'active',
  paused: 'warn',
  rolling_back: 'warn',
  completed: 'good',
  failed: 'bad',
  aborted: 'neutral',
  rolled_back: 'good',
};

const HOST_TONE: Record<FleetHostStatus, Tone> = {
  pending: 'neutral',
  running: 'active',
  succeeded: 'good',
  failed: 'bad',
  denied: 'warn',
  skipped: 'neutral',
  unreachable: 'warn',
  'auth-required': 'warn',
  error: 'bad',
  // The machine was put back: whole again, so it reads green — the badge
  // still says "restored", so the failure it came from is not hidden.
  restored: 'good',
  // The restore failed too: the machine may be half changed, so it reads red
  // and a human has to look at it.
  'restore-failed': 'bad',
};

/** A host that ran may have changed the machine even when it did not succeed. */
const ROLLBACKABLE: readonly FleetHostStatus[] = [
  'succeeded', 'failed', 'running', 'error', 'restore-failed',
];

function Badge({ tone, children }: { tone: Tone; children: React.ReactNode }) {
  return (
    <span className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${TONE_CLASS[tone]}`}>
      {children}
    </span>
  );
}

function ControlButton({
  testId,
  onClick,
  disabled,
  icon,
  label,
}: {
  testId: string;
  onClick: () => void;
  disabled?: boolean;
  icon: React.ReactNode;
  label: string;
}) {
  return (
    <button
      type="button"
      data-testid={testId}
      onClick={onClick}
      disabled={disabled}
      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded border border-border/60 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-muted/60 disabled:pointer-events-none disabled:opacity-50"
    >
      {icon}
      {label}
    </button>
  );
}

export interface FleetRolloutCardProps {
  rollout: RolloutSnapshot;
  onPause?: () => void;
  onResume?: () => void;
  onAbort?: () => void;
  /** Halts the run and reports the machines to undo; nothing is undone here. */
  onRollback?: () => void;
  /** A control is in flight — every button dims so a click cannot double up. */
  onDismiss?: () => void;
  busy?: boolean;
}

export function FleetRolloutCard({
  rollout,
  onPause,
  onResume,
  onAbort,
  onRollback,
  onDismiss,
  busy,
}: FleetRolloutCardProps) {
  const { t } = useI18n();
  // A finished rollout is a receipt: it starts folded so the transcript stays
  // readable, and the user opens it when they want the per-machine detail.
  const [expanded, setExpanded] = useState(rollout.live);

  const finished = rollout.hosts.filter(host => (
    host.status === 'succeeded' || host.status === 'failed'
    || host.status === 'denied' || host.status === 'skipped'
    || host.status === 'unreachable' || host.status === 'auth-required'
    || host.status === 'error' || host.status === 'restored'
    || host.status === 'restore-failed'
  )).length;
  const succeeded = rollout.hosts.filter(host => host.status === 'succeeded').length;
  const restored = rollout.hosts.filter(host => host.status === 'restored').length;
  const needsHuman = rollout.hosts.filter(host => host.status === 'restore-failed').length;
  const canRollBack = rollout.hosts.some(host => ROLLBACKABLE.includes(host.status));

  return (
    <div
      data-testid="fleet-rollout-card"
      className="rounded-lg border border-border/70 bg-card/70 p-3 space-y-2"
    >
      <div className="flex items-start gap-2">
        <button
          type="button"
          data-testid="fleet-rollout-toggle"
          onClick={() => setExpanded(open => !open)}
          aria-expanded={expanded}
          className="mt-0.5 shrink-0 cursor-pointer text-muted-foreground hover:text-foreground"
        >
          {expanded ? <ChevronDown size={16} /> : <ChevronRight size={16} />}
        </button>
        <Radar size={16} className="mt-0.5 shrink-0 text-blue-500" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-sm font-medium" title={rollout.title}>{rollout.title}</span>
            <Badge tone={PHASE_TONE[rollout.phase]}>
              {t(`ai.fleet.phase.${rollout.phase}`)}
            </Badge>
          </div>
          <div className="text-[11px] leading-4 text-muted-foreground">
            {t('ai.fleet.progress', {
              done: String(finished),
              ok: String(succeeded),
              total: String(rollout.hosts.length),
            })}
            {restored > 0
              ? ` · ${t('ai.fleet.restoredSummary', { count: String(restored) })}`
              : ''}
            {needsHuman > 0
              ? ` · ${t('ai.fleet.needsHumanSummary', { count: String(needsHuman) })}`
              : ''}
            {rollout.groupPath ? ` · ${rollout.groupPath}` : ''}
          </div>
        </div>
        {!rollout.live && onDismiss && (
          <button type="button" data-testid="fleet-rollout-close" onClick={onDismiss}
            title={t('ai.plan.closeReceipt')} aria-label={t('ai.plan.closeReceipt')}
            className="rounded px-1 text-muted-foreground hover:bg-muted">&times;</button>
        )}
      </div>

      {expanded ? (
        <div className="space-y-2">
          <div className="space-y-1">
            <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
              {t('ai.fleet.hostsLabel')}
            </div>
            {rollout.hosts.map(host => (
              <div
                key={`${host.hostId}:${host.stepId ?? ''}`}
                data-testid="fleet-rollout-host"
                className="flex items-center gap-2 rounded-md border border-border/50 px-2 py-1"
              >
                <div className="min-w-0 flex-1">
                  <div className="truncate text-[11px] font-medium" title={host.label}>{host.label}</div>
                  {host.hostname ? (
                    <div className="truncate font-mono text-[10px] text-muted-foreground">{host.hostname}</div>
                  ) : null}
                  {host.reason ? (
                    <div className="truncate text-[10px] text-muted-foreground" title={host.reason}>
                      {host.reason}
                    </div>
                  ) : null}
                </div>
                {host.exitCode === null || host.exitCode === undefined ? null : (
                  <span className="shrink-0 font-mono text-[10px] text-muted-foreground">
                    {t('ai.fleet.exitCode', { code: String(host.exitCode) })}
                  </span>
                )}
                <Badge tone={HOST_TONE[host.status]}>
                  {t(`ai.fleet.hostStatus.${host.status}`)}
                </Badge>
              </div>
            ))}
          </div>

          {rollout.gates.length > 0 ? (
            <div className="space-y-1">
              <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                {t('ai.fleet.gatesLabel')}
              </div>
              {rollout.gates.map((gate, index) => (
                <div
                  key={`${gate.batch}:${gate.kind}:${index}`}
                  data-testid="fleet-rollout-gate"
                  className="flex items-center gap-2 rounded-md border border-border/50 px-2 py-1 text-[11px]"
                >
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-muted-foreground">
                      {t('ai.fleet.gate', { batch: String(gate.batch), kind: gate.kind })}
                    </div>
                    {gate.reason ? (
                      <div className="truncate text-[10px] text-muted-foreground" title={gate.reason}>
                        {gate.reason}
                      </div>
                    ) : null}
                  </div>
                  <Badge tone={gate.passed ? 'good' : 'bad'}>
                    {t(gate.passed ? 'ai.fleet.gatePassed' : 'ai.fleet.gateFailed')}
                  </Badge>
                </div>
              ))}
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="flex flex-wrap items-center gap-1.5">
        {rollout.live && rollout.phase !== 'paused' && onPause ? (
          <ControlButton
            testId="fleet-rollout-pause"
            onClick={onPause}
            disabled={busy}
            icon={<Pause size={12} />}
            label={t('ai.fleet.pause')}
          />
        ) : null}
        {rollout.live && rollout.phase === 'paused' && onResume ? (
          <ControlButton
            testId="fleet-rollout-resume"
            onClick={onResume}
            disabled={busy}
            icon={<Play size={12} />}
            label={t('ai.fleet.resume')}
          />
        ) : null}
        {rollout.live && onAbort ? (
          <ControlButton
            testId="fleet-rollout-abort"
            onClick={onAbort}
            disabled={busy}
            icon={<Square size={12} />}
            label={t('ai.fleet.abort')}
          />
        ) : null}
        {/* Not gated on `live`: halting a finished run is how the user asks for
            the inverse plan of a rollout that already went wrong. */}
        {canRollBack && onRollback ? (
          <ControlButton
            testId="fleet-rollout-rollback"
            onClick={onRollback}
            disabled={busy}
            icon={<Undo2 size={12} />}
            label={t('ai.fleet.rollback')}
          />
        ) : null}
        {!rollout.live ? (
          <span className="text-[10px] text-muted-foreground">{t('ai.fleet.finishedHint')}</span>
        ) : null}
      </div>
    </div>
  );
}

export default FleetRolloutCard;
