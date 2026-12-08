/**
 * Which provider and model an agent runs on.
 *
 * The operator picks a provider and a model in the chat, and the same agent
 * may be asked to work outside the chat — a fleet run configures machines
 * without an operator in a conversation. Both doors have to end up on the same
 * endpoint, or the fleet would refuse to start on a machine whose agent the
 * operator has configured perfectly well.
 *
 * So the rule lives here, as a pure function of the operator's settings:
 *
 * - the agent's own provider override wins over the active provider;
 * - with an override, the agent's own model wins over that provider's
 *   default; without one, the provider's default wins over the active model.
 *
 * The chat reads the rule from its own live state; the fleet reads it from
 * storage. Neither has to know how the other stores it.
 */

import type { ProviderConfig } from '../../infrastructure/ai/types';

/** The provider and model an agent runs on. */
export interface AgentModelSelection {
  /** The provider the agent runs on, when one is configured. */
  provider: ProviderConfig | undefined;
  /** The model the agent runs on; empty when none is configured. */
  modelId: string;
}

/** The operator's settings, as the rule reads them. */
export interface AgentModelSettings {
  providers: readonly ProviderConfig[];
  /** The provider the operator picked in the chat. */
  activeProviderId: string;
  /** The model the operator picked in the chat. */
  activeModelId: string;
  /** The provider each agent is bound to, by agent id. */
  agentProviderMap: Readonly<Record<string, string>>;
  /** The model each agent last used, by agent id. */
  agentModelMap: Readonly<Record<string, string>>;
  /** The agent the selection is for. */
  agentId: string;
}

/**
 * The provider and model an agent runs on.
 *
 * The provider is missing when the agent is bound to nothing that exists —
 * the operator removed it, or never chose one. The model is then empty as
 * well, unless the active model is still on record. Whether a provider that
 * is switched off may still be used is the caller's business.
 */
export function resolveAgentProviderSelection(
  settings: AgentModelSettings,
): AgentModelSelection {
  const trim = (value: string | undefined | null): string => (value ?? '').trim();

  const overrideId = settings.agentProviderMap[settings.agentId];
  const overrideProvider = overrideId
    ? settings.providers.find(provider => provider.id === overrideId)
    : undefined;
  const provider = overrideProvider
    ?? settings.providers.find(entry => entry.id === settings.activeProviderId);

  const modelId = overrideProvider
    ? trim(settings.agentModelMap[settings.agentId]) || trim(provider.defaultModel)
    : trim(provider?.defaultModel) || trim(settings.activeModelId);

  return { provider, modelId };
}
