import { AgentRuntime } from './agentRuntime';

import { policyOpsTurnDriver } from './turnDrivers/policyOps/policyOpsTurnDriver';
import { externalSdkTurnDriver } from './turnDrivers/externalSdkTurnDriver';

export const globalAgentRuntime = new AgentRuntime({
  drivers: [policyOpsTurnDriver, externalSdkTurnDriver],
});

export function getAgentRuntime(): AgentRuntime {
  return globalAgentRuntime;
}
