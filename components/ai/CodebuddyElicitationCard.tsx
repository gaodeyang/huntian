/**
 * CodebuddyElicitationCard — thin wrapper over InteractionCard (interactions.md
 * §6.1). The form renderer is the generalized elicitation form; this wrapper
 * keeps the existing i18n keys (ai.codebuddy.elicitation.*) and the
 * accept / decline / cancel response contract, including "a failed response
 * keeps the card alive".
 */

import React, { useMemo } from 'react';
import { useI18n } from '../../application/i18n/I18nProvider';
import type { InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';
import type {
  CodebuddyElicitation,
  CodebuddyElicitationAction,
} from '../../infrastructure/ai/shared/codebuddyElicitations';
import { InteractionCard } from './InteractionCard';

export const CodebuddyElicitationCard: React.FC<{
  elicitation: CodebuddyElicitation;
  onRespond: (
    action: CodebuddyElicitationAction,
    content?: Record<string, unknown>,
  ) => Promise<void>;
}> = ({ elicitation, onRespond }) => {
  const { t } = useI18n();
  const request = useMemo<InteractionRequest>(() => ({
    interactionId: elicitation.elicitationId,
    kind: 'form',
    source: 'codebuddy',
    backend: 'external-sdk',
    chatSessionId: elicitation.chatSessionId,
    title: elicitation.request.message || 'CodeBuddy elicitation',
    ...(elicitation.request.requestedSchema
      ? { schema: elicitation.request.requestedSchema }
      : {}),
    persistence: 'turn',
  }), [elicitation]);

  return (
    <InteractionCard
      request={request}
      labels={{
        title: t('ai.codebuddy.elicitation.title'),
        description: elicitation.request.message || t('ai.codebuddy.elicitation.description'),
        select: t('ai.codebuddy.elicitation.select'),
        yes: t('ai.codebuddy.elicitation.yes'),
        no: t('ai.codebuddy.elicitation.no'),
        cancel: t('common.cancel'),
        decline: t('ai.codebuddy.elicitation.decline'),
        submit: t('ai.codebuddy.elicitation.accept'),
        validationKeyPrefix: 'ai.codebuddy.elicitation.validation',
      }}
      onSubmit={(payload) => onRespond('accept', payload.value as Record<string, unknown>)}
      onCancel={() => onRespond('cancel')}
      onDecline={() => onRespond('decline')}
    />
  );
};
