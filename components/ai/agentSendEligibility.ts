import type { ExternalAgentConfig } from "../../infrastructure/ai/types";
import { getExternalAgentSdkBackend } from "../../infrastructure/ai/managedAgents";
import { isBuiltinAgentId } from "../../infrastructure/ai/harness/backendRegistry";

export function findEnabledExternalAgent(
  agents: ExternalAgentConfig[],
  agentId: string,
): ExternalAgentConfig | undefined {
  return agents.find((agent) =>
    agent.id === agentId &&
    agent.enabled &&
    agent.available !== false &&
    Boolean(getExternalAgentSdkBackend(agent)));
}

export function canSendWithAgent(
  agentId: string,
  agents: ExternalAgentConfig[],
): boolean {
  return isBuiltinAgentId(agentId) || Boolean(findEnabledExternalAgent(agents, agentId));
}
