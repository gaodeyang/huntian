import type { AgentUsage } from '../../types';
import { upsertAgentActivity } from '../../../../domain/agentActivity';

export { upsertAgentActivity };

export function resolveEstimatedUsageFallback(
  prompt: string,
  actualUsageReported: boolean,
): AgentUsage | null {
  if (actualUsageReported) return null;
  const estimatedTokens = Math.ceil(prompt.length / 4);
  return {
    inputTokens: estimatedTokens,
    outputTokens: 0,
    totalTokens: estimatedTokens,
    estimated: true,
  };
}
