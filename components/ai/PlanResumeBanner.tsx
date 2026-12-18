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
  onEnd?: () => void;
  disabled?: boolean;
}

export function PlanResumeBanner({ state, onResume, onEnd, disabled }: PlanResumeBannerProps) {
  const { t } = useI18n();
  const [confirmEnd, setConfirmEnd] = React.useState(false);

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

  return (
    <div
      role="status"
      data-testid="plan-banner-resume"
      className="mx-3 mb-1.5 flex flex-wrap items-center gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-2.5 py-1.5 text-[11px] leading-4 text-amber-600 dark:text-amber-400"
    >
      <span className="min-w-0 basis-full break-words">
        <span className="font-medium">{state.failedStepId
          ? t('ai.plan.failedStep', { step: state.failedStepId })
          : t('ai.plan.resumeTitle')}</span>
        {' '}
        <span>{confirmEnd ? t('ai.plan.endWarning') : t('ai.plan.resumeBody', { goal: state.goal })}</span>
      </span>
      {onEnd && (
        <button
          type="button"
          data-testid="plan-banner-end-button"
          disabled={disabled}
          onClick={() => {
            if (confirmEnd) onEnd();
            setConfirmEnd(!confirmEnd);
          }}
          className="rounded border border-current/30 px-2 py-0.5 font-medium hover:bg-amber-500/20 disabled:opacity-50"
        >
          {t(confirmEnd ? 'ai.plan.endConfirm' : 'ai.plan.endButton')}
        </button>
      )}
      {confirmEnd ? (
        <button type="button" className="px-2 py-0.5" onClick={() => setConfirmEnd(false)}>
          {t('common.cancel')}
        </button>
      ) : onResume ? (
        <button
          type="button"
          data-testid="plan-banner-resume-button"
          disabled={disabled}
          onClick={onResume}
          className="shrink-0 rounded border border-amber-500/40 px-2 py-0.5 text-[11px] font-medium transition-colors hover:bg-amber-500/20 cursor-pointer disabled:pointer-events-none disabled:opacity-50"
        >
          {t('ai.plan.resumeButton')}
        </button>
      ) : null}
    </div>
  );
}

export default PlanResumeBanner;
