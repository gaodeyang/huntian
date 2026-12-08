/**
 * The panel's own approval surface.
 *
 * The panel raises two kinds of card: the plan approval the operator answers
 * before anything runs, and the health gate a rollout asks between batches.
 * Both are rendered here, on the same components the chat uses — the
 * `PlanApprovalCard` and the `InteractionCard` — so the operator reads the
 * same thing whichever door the release came through.
 *
 * The answers go back through the shared interaction gate, not through a
 * panel-private channel: the registry is the source of truth, so a stale click
 * is a no-op and the first answer wins, exactly as it is in a chat.
 *
 * The surface is an inline overlay rather than a Radix dialog: a portal
 * renders nothing under the test renderer, and this card is the one piece of
 * the panel that has to be provable — the operator's answer must reach the
 * store that issues the grants.
 */

import React, { useCallback } from 'react';
import { X } from 'lucide-react';

import { useI18n } from '../../application/i18n/I18nProvider';
import {
  answerFleetPanelInteraction,
  skipFleetPanelInteraction,
} from '../../application/state/fleetPlanController';
import type { InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';
import { InteractionCard, type InteractionCardSubmitPayload } from '../ai/InteractionCard';
import { Button } from '../ui/button';

export interface FleetApprovalDialogProps {
  /** The card the operator has to answer, when one is pending. */
  request: InteractionRequest | null;
  /**
   * Who receives the answer.
   *
   * The rollout answers to the panel's own controller. The architecture run
   * has a controller of its own — it keeps its own plan store — so the answer
   * has to go there instead. Both go through the same shared gate, so a stale
   * click is a no-op either way.
   */
  onAnswer?: (interactionId: string, payload: InteractionCardSubmitPayload) => void;
  onSkip?: (interactionId: string, status: 'skipped' | 'deferred') => void;
}

export function FleetApprovalDialog({ request, onAnswer, onSkip }: FleetApprovalDialogProps) {
  const { t } = useI18n();

  const handleSubmit = useCallback((interactionId: string, payload: InteractionCardSubmitPayload) => {
    if (onAnswer) {
      onAnswer(interactionId, payload);
      return;
    }
    answerFleetPanelInteraction(interactionId, payload);
  }, [onAnswer]);

  const handleSkip = useCallback((status: 'skipped' | 'deferred') => {
    if (!request) return;
    if (onSkip) {
      onSkip(request.interactionId, status);
      return;
    }
    skipFleetPanelInteraction(request.interactionId, status);
  }, [request, onSkip]);

  if (!request) return null;

  // A gate that does not allow a defer must not offer one: the operator's only
  // answers are "continue" and "stop", and anything else holds the fleet back.
  const canDefer = request.allowDefer !== false;

  return (
    <div
      className="absolute inset-0 z-40 flex items-start justify-center overflow-y-auto bg-background/85 p-4 backdrop-blur-[2px]"
      data-testid="fleet-approval"
    >
      <div className="mt-6 w-full max-w-2xl rounded-lg border border-border/70 bg-background p-3 shadow-2xl">
        <div className="mb-2 flex items-center justify-between gap-2">
          <span className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">
            {t('vault.fleet.rollout.approvalTitle')}
          </span>
          <Button
            variant="ghost"
            size="sm"
            className="h-6 w-6 p-0"
            onClick={() => handleSkip('deferred')}
            aria-label={t('common.close')}
            data-testid="fleet-approval-close"
          >
            <X size={13} />
          </Button>
        </div>
        <InteractionCard
          request={request}
          onSubmit={payload => { handleSubmit(request.interactionId, payload); }}
          onSkip={() => handleSkip('skipped')}
          {...(canDefer ? { onDefer: () => handleSkip('deferred') } : {})}
        />
      </div>
    </div>
  );
}

export default FleetApprovalDialog;
