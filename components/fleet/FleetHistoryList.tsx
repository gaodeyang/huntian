/**
 * The rollout history of one environment.
 *
 * It lives outside the scroll flow of the canvas, behind the status strip's
 * toggle, because a rollout that is still walking has to stay visible while
 * the drawer is closed — and the drawer is where the history used to be pushed
 * out of sight.
 *
 * The list reads the run registry and never writes to it. Exporting the audit
 * trail is a side effect, so it is handed in as a callback.
 */

import React from 'react';
import { Download } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { RolloutSnapshot } from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import { Button } from '../ui/button';
import { STATUS_TONE } from './fleetStatusTone';

export interface FleetHistoryListProps {
  runs: readonly RolloutSnapshot[];
  /** The chat session whose audit trail is being exported right now. */
  exporting: string | null;
  onExport: (chatSessionId: string) => void;
}

export function FleetHistoryList({ runs, exporting, onExport }: FleetHistoryListProps) {
  const { t } = useI18n();

  if (runs.length === 0) {
    return (
      <p className="text-[11px] text-muted-foreground" data-testid="fleet-no-runs">
        {t('vault.fleet.noRuns')}
      </p>
    );
  }

  return (
    <div className="space-y-2" data-testid="fleet-history-list">
      {runs.map(run => {
        const succeeded = run.hosts.filter(host => host.status === 'succeeded').length;
        const failed = run.hosts.filter(host => (
          host.status === 'failed' || host.status === 'error'
          || host.status === 'unreachable' || host.status === 'denied'
          || host.status === 'restore-failed'
        )).length;
        // A restored machine is its own bucket: the change failed on it, but
        // the restore put it back, so counting it as failed would say the
        // machine was left half changed.
        const restored = run.hosts.filter(host => host.status === 'restored').length;
        return (
          <div
            key={run.runId}
            data-testid="fleet-run"
            className="space-y-1.5 rounded-md border border-border/60 p-2"
          >
            <div className="flex items-center gap-2">
              <span className="min-w-0 flex-1 truncate text-xs font-medium" title={run.title}>
                {run.title}
              </span>
              <span className="shrink-0 rounded bg-muted/60 px-1.5 py-0.5 text-[10px] font-medium text-muted-foreground">
                {t(`vault.fleet.phase.${run.phase}`)}
              </span>
              {run.chatSessionId ? (
                <Button
                  size="sm"
                  variant="ghost"
                  className="h-6 shrink-0 gap-1 px-1.5 text-[10px]"
                  disabled={exporting === run.chatSessionId}
                  onClick={() => onExport(run.chatSessionId!)}
                  data-testid="fleet-export-audit"
                >
                  <Download size={11} />
                  {t('vault.fleet.exportAudit')}
                </Button>
              ) : null}
            </div>
            <div className="text-[10px] text-muted-foreground">
              {t('vault.fleet.runSummary', {
                ok: String(succeeded),
                failed: String(failed),
                total: String(run.hosts.length),
              })}
              {restored > 0
                ? ` · ${t('vault.fleet.restoredSummary', { count: String(restored) })}`
                : ''}
              {run.groupPath ? ` · ${run.groupPath}` : ''}
            </div>
            <div className="flex flex-wrap gap-1">
              {run.hosts.map(host => (
                <span
                  key={`${host.hostId}:${host.stepId ?? ''}`}
                  className={`rounded border border-border/40 px-1.5 py-0.5 text-[10px] ${STATUS_TONE[host.status]}`}
                  title={host.reason ?? host.hostname ?? host.label}
                >
                  {host.label}
                </span>
              ))}
            </div>
            {run.gates.length > 0 ? (
              <div className="space-y-0.5">
                {run.gates.map((gate, index) => (
                  <div
                    key={`${gate.batch}:${gate.kind}:${index}`}
                    className={`text-[10px] ${gate.passed ? 'text-green-600' : 'text-red-600'}`}
                  >
                    {t('vault.fleet.gateLine', {
                      batch: String(gate.batch),
                      kind: gate.kind,
                      verdict: t(gate.passed ? 'vault.fleet.gatePassed' : 'vault.fleet.gateFailed'),
                    })}
                    {gate.reason ? ` — ${gate.reason}` : ''}
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </div>
  );
}

export default FleetHistoryList;
