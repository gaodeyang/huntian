/**
 * The rollout being composed, in the conversation.
 *
 * The operator writes a release in the fleet panel, but they talk to the agent
 * in the terminal — so the thing they are composing has to be visible where
 * they talk, and the agent has to be able to read and change it. This card is
 * that window: it shows the goal, the target, the steps and what is still
 * missing.
 *
 * It is a reader and nothing else. There is no approve button and no execute
 * button, because the fleet panel is the only approval path — a second one
 * here would let a release go out without the card the operator has learned to
 * read. Submitting happens in the panel; this card shows what will be
 * submitted.
 *
 * It is also not a message. The transcript is a list of `ChatMessage`s, and a
 * card that joined that list would be something the approval logic could pick
 * up. This one is rendered at the end of the conversation, so it cannot become
 * a second way to release a fleet.
 */

import React from 'react';
import { ClipboardList } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import { fleetDraftErrorLines, fleetStepShapeLine } from '../../application/state/fleetDraftMessages';
import { useFleetDraft } from '../../application/state/fleetDraftStore';

export function FleetDraftCard() {
  const { t } = useI18n();
  const { draft, targetLabel, summary, errors, ready, hasContent, releasedAt } = useFleetDraft();

  // The card is about what is being composed. Once the release is under way
  // the rollout card takes over, and the draft steps back until it is edited.
  if (!hasContent || releasedAt !== null) return null;

  return (
    <div
      data-testid="fleet-draft-card"
      className="rounded-lg border border-border/70 bg-card/70 p-3 space-y-2"
    >
      <div className="flex items-center gap-2">
        <ClipboardList size={16} className="shrink-0 text-blue-500" />
        <span className="min-w-0 flex-1 truncate text-sm font-medium">
          {t('ai.fleet.draft.title')}
        </span>
        <span
          data-testid="fleet-draft-state"
          className={`shrink-0 rounded px-1.5 py-0.5 text-[10px] font-medium ${
            ready
              ? 'bg-green-600/10 text-green-600'
              : 'bg-amber-600/10 text-amber-600'
          }`}
        >
          {ready ? t('ai.fleet.draft.ready') : t('ai.fleet.draft.missing')}
        </span>
      </div>

      <div className="space-y-0.5 text-[11px] leading-4">
        <div className="flex gap-1.5">
          <span className="shrink-0 font-medium text-foreground/80">{t('ai.fleet.draft.goal')}</span>
          <span data-testid="fleet-draft-goal" className="min-w-0 break-words">
            {draft.goal.trim() || t('ai.fleet.draft.noGoal')}
          </span>
        </div>
        <div className="flex flex-wrap gap-x-1.5">
          <span className="shrink-0 font-medium text-foreground/80">{t('ai.fleet.draft.target')}</span>
          <span data-testid="fleet-draft-target" className="min-w-0 break-words">
            {targetLabel || t('ai.fleet.draft.noTarget')}
          </span>
          <span data-testid="fleet-draft-hosts" className="text-muted-foreground">
            {t('vault.fleet.preview.hosts', { count: String(summary.hostCount) })}
          </span>
        </div>
      </div>

      {summary.steps.length > 0 ? (
        <div className="space-y-1">
          <div className="text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('ai.fleet.draft.steps')}
          </div>
          <ul className="space-y-0.5 text-[11px] leading-4 text-foreground" data-testid="fleet-draft-steps">
            {summary.steps.map((shape, index) => {
              const step = draft.steps[index];
              return (
                <li key={step?.id ?? index}>
                  {index + 1}. {step?.title?.trim() || t('ai.fleet.draft.unnamedStep')}
                  {' — '}
                  {fleetStepShapeLine(shape, t)}
                </li>
              );
            })}
          </ul>
        </div>
      ) : null}

      {errors.length > 0 ? (
        <ul className="space-y-0.5 text-[11px] leading-4 text-red-600" data-testid="fleet-draft-errors">
          {errors.flatMap(error => fleetDraftErrorLines(error, draft.steps, t)).map((line, index) => (
            <li key={`${line}:${index}`}>{line}</li>
          ))}
        </ul>
      ) : null}

      <p className="text-[10px] leading-4 text-muted-foreground">
        {t('ai.fleet.draft.hint')}
      </p>
    </div>
  );
}

export default FleetDraftCard;
