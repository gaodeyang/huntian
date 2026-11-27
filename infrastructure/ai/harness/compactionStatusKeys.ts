/** i18n keys for compaction status — resolved in useAgentCompactionUi. */
export const AGENT_COMPACTION_STATUS_KEYS = {
  preTurn: 'ai.chat.compactingContext',
  step: 'ai.chat.compactingStep',
  retry: 'ai.chat.compactionRetry',
} as const;

export type AgentCompactionStatusKey =
  typeof AGENT_COMPACTION_STATUS_KEYS[keyof typeof AGENT_COMPACTION_STATUS_KEYS];
