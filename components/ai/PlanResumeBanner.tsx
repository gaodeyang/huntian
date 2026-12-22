/**
 * Resume / read-only banner for interrupted plans (spec.md §3.1).
 *
 * Dumb renderer for `usePlanResumeBanner` state: the resume variant offers
 * the explicit affordance (the click sends a canned message that the model
 * answers with `plan_resume`), the read-only variant only informs — a plan
 * driven by another window is never actionable here.
 */

import React from 'react';

import { useI18n } from '../../application/i18n/I18nProvider';
import type { PlanBannerState } from '../../application/state/usePlanResumeBanner';

interface PlanResumeBannerProps {
  state: PlanBannerState;
  onResume?: () => void;
  onRepair?: () => void;
  onEnd?: () => void | Promise<void>;
  disabled?: boolean;
}

export function PlanResumeBanner({ state, onResume, onRepair, onEnd, disabled }: PlanResumeBannerProps) {
  const { t } = useI18n();
  const [confirmation, setConfirmation] = React.useState<PlanBannerState>();
  const confirmEnd = confirmation?.planId === state.planId && confirmation.revision === state.revision;
  const [collapsed, setCollapsed] = React.useState(false);
  const [ending, setEnding] = React.useState(false);
  const recovery = state.recovery;
  const unknown = recovery?.kind === 'unknown';
  const inspect = recovery?.kind === 'unknown' && !!recovery.inspection;
  const verify = recovery?.kind === 'verify';

  if (state.kind === 'read-only') {
    return (
      <div
        role="status"
        data-testid="plan-banner-readonly"
        className="mx-3 mb-1.5 rounded-md border border-border/50 bg-muted/30 px-2.5 py-1.5 text-[11px] leading-4 text-muted-foreground"
      >
        <span className="font-medium text-foreground/70">{t('ai.plan.readOnlyTitle')}</span>
        {' '}
        <span>{t('ai.plan.readOnlyBody')}</span>
        <span className="mt-0.5 block truncate text-foreground/50" title={state.goal}>
          {state.goal}
        </span>
      </div>
    );
  }

  if (collapsed) return (
    <button type="button" data-testid="plan-banner-expand" onClick={() => setCollapsed(false)}
      className="mx-3 mb-1.5 block max-w-[90%] truncate text-xs text-amber-600 hover:underline">
      {t('ai.plan.expand')} · {state.goal}
    </button>
  );

  return (
    <div
      role="status"
      data-testid="plan-banner-resume"
      className="mx-3 mb-1.5 flex flex-wrap items-center gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-4 text-amber-600 dark:text-amber-400"
    >
      <span className="min-w-0 basis-full break-words">
        {!confirmEnd && (
          <button type="button" data-testid="plan-banner-collapse" aria-label={t('ai.plan.collapse')}
            title={t('ai.plan.collapse')} onClick={() => setCollapsed(true)}
            className="float-right rounded px-1.5 hover:bg-amber-500/20">&times;</button>
        )}
        {state.total !== undefined && <span className="block truncate font-medium" title={state.goal}>
          v{state.revision?.revisions?.at(-1)?.version ?? 1} · {t('ai.plan.progress', { done: String(state.completed), total: String(state.total) })} · {state.goal}
        </span>}
        <span className="font-medium">{recovery
          ? t(unknown ? 'ai.plan.unknownTitle' : 'ai.plan.verifyTitle', { step: recovery.stepId })
          : state.failedStepId ? t('ai.plan.failedStep', { step: state.failedStepId }) : t('ai.plan.resumeTitle')}</span>
        {' '}
        <span>{confirmEnd ? t('ai.plan.endWarning') : recovery
          ? t(unknown ? 'ai.plan.unknownBody' : 'ai.plan.verifyBody')
          : t('ai.plan.resumeBody', { goal: state.goal })}</span>
        {state.failure && !confirmEnd && (
          <span className="block max-h-24 overflow-auto break-words" data-testid="plan-failure-evidence">
            {state.failure.verification && <strong className="block">{t('ai.plan.checkFailed')}</strong>}
            {state.failure.reason && <span className="block font-mono">{state.failure.reason}</span>}
            {!recovery && !!state.failure.targets.length && <span className="block">{t('ai.plan.hostsLabel')}: {state.failure.targets.join(', ')}</span>}
            {!!state.failure.blocked.length && <span className="block">{t('ai.plan.blocked')}: {state.failure.blocked.join(', ')}</span>}
            <span className="block">{t('ai.plan.sideEffects')}</span>
          </span>
        )}
        {confirmEnd && disabled && <span className="block">{t('ai.plan.stopReply')}</span>}
        {inspect && !confirmEnd && <span className="block">{t('ai.plan.inspectHint')}</span>}
        {recovery && recovery.targets.length > 0 && (
          <span className="block max-h-20 overflow-auto break-all">{t('ai.plan.hostsLabel')}: {recovery.targets.join(', ')}</span>
        )}
      </span>
      {!!state.revision?.revisions?.length && !confirmEnd && (
        <details className="basis-full max-h-28 overflow-auto break-words">
          <summary className="cursor-pointer">{t('ai.plan.versions')}</summary>
          {state.revision.revisions.map(entry => (
            <div key={entry.version} className="mt-1">
              v{entry.version - 1} → v{entry.version} · {entry.reason || t('ai.plan.editedBadge')}
              {entry.changes.map(change => <pre key={change.stepId} className="whitespace-pre-wrap break-all">
                {change.stepId}: − {change.before}{'\n'}+ {change.after}
              </pre>)}
            </div>
          ))}
        </details>
      )}
      {onRepair && !confirmEnd && state.failure?.repairable && (
        <button type="button" data-testid="plan-banner-repair" onClick={onRepair} disabled={disabled}
          className="rounded border border-current/40 px-2 py-0.5 font-medium disabled:opacity-50">
          {t('ai.plan.repair')}
        </button>
      )}
      {onEnd && (
        <button
          type="button"
          data-testid="plan-banner-end-button"
          disabled={ending}
          onClick={async () => {
            if (!confirmEnd) return setConfirmation(state);
            setEnding(true);
            try { await onEnd(); } finally { setEnding(false); setConfirmation(undefined); }
          }}
          className="rounded border border-current/30 px-2 py-0.5 font-medium hover:bg-amber-500/20 disabled:opacity-50"
        >
          {t(confirmEnd ? 'ai.plan.endConfirm' : 'ai.plan.endButton')}
        </button>
      )}
      {confirmEnd ? (
        <button type="button" className="px-2 py-0.5" disabled={ending} onClick={() => setConfirmation(undefined)}>
          {t('common.cancel')}
        </button>
      ) : onResume && (!unknown || inspect) ? (
        <button
          type="button"
          data-testid="plan-banner-resume-button"
          disabled={disabled}
          onClick={onResume}
          className="shrink-0 rounded border border-amber-500/40 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-amber-500/20 cursor-pointer disabled:pointer-events-none disabled:opacity-50"
        >
          {t(inspect ? 'ai.plan.inspectButton' : verify ? 'ai.plan.verifyButton' : 'ai.plan.resumeButton')}
        </button>
      ) : null}
    </div>
  );
}

export default PlanResumeBanner;
