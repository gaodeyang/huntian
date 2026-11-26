/**
 * CodexUserInputCard — thin wrapper over InteractionCard (interactions.md §6.1).
 * The questions array renders with per-question select semantics; the option
 * label stays the wire value (the Codex adapter boundary expects labels).
 * Keeps its existing i18n keys (ai.codex.appServer.userInput.*) via labels.
 */

import React, { useMemo } from 'react';
import { useI18n } from '../../application/i18n/I18nProvider';
import type { CodexAppServerInteraction } from '../../infrastructure/ai/shared/codexAppServerInteractions';
import type { InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';
import { InteractionCard } from './InteractionCard';

type UserInputInteraction = Extract<CodexAppServerInteraction, { kind: 'user-input' }>;

export const CodexUserInputCard: React.FC<{
  interaction: UserInputInteraction;
  onSubmit: (answers: Record<string, { answers: string[] }>) => void | Promise<void>;
  onSkip: () => void | Promise<void>;
}> = ({ interaction, onSubmit, onSkip }) => {
  const { t } = useI18n();
  const request = useMemo<InteractionRequest>(() => ({
    interactionId: interaction.interactionId,
    kind: 'select',
    source: 'codex-app-server',
    backend: 'external-sdk',
    chatSessionId: interaction.chatSessionId,
    title: interaction.questions[0]?.question || 'Codex user input',
    questions: interaction.questions,
    persistence: 'turn',
  }), [interaction]);

  return (
    <InteractionCard
      request={request}
      labels={{
        title: t('ai.codex.appServer.userInput.title'),
        description: t('ai.codex.appServer.userInput.description'),
        other: t('ai.codex.appServer.userInput.other'),
        skip: t('ai.codex.appServer.userInput.skip'),
        submit: t('ai.codex.appServer.userInput.submit'),
        ...(interaction.autoResolutionMs
          ? { footerHint: t('ai.codex.appServer.userInput.autoResolve') }
          : {}),
      }}
      onSubmit={(payload) => (payload.answers ? onSubmit(payload.answers) : undefined)}
      onSkip={onSkip}
    />
  );
};
