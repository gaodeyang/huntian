import type { AgentBackend } from './types';

/**
 * Data-driven description of each agent backend. Every hard-coded
 * `backend === 'policy-ops'` style branch in the harness reads its behaviour from
 * this table instead, so adding a backend means adding a row, not a fork.
 */
export interface BackendDescriptor {
  readonly backend: AgentBackend;
  /** Sidebar agent id for builtins; undefined for external agents. */
  readonly agentId?: string;
  /** Product-facing name shown in the agent selector. */
  readonly displayName?: string;
  /** Product-facing subtitle shown in the agent selector. */
  readonly description?: string;
  /** Label emitted on turn_start when no external agent name applies. */
  readonly label?: string;
  /** True when the harness owns the model call (vs. delegating to an external SDK). */
  readonly ownsModelCall: boolean;
  readonly supportsTools: boolean;
  readonly supportsApproval: boolean;
  /** Merge the user message into the session working-memory goal. */
  readonly mergesUserGoal: boolean;
  /** Scope reversible secret redaction to this chat session. */
  readonly scopedSecretRedaction: boolean;
  /** External (plugin/CLI) agent driven through the SDK bridge. */
  readonly isExternalAgent: boolean;
}

/**
 * The builtin agent's id.
 *
 * It is the key the operator's per-agent settings are filed under — the
 * provider and model maps both carry it — so any code that has to answer
 * "which provider does the builtin agent run on" reads it from here rather
 * than spelling the string out.
 */
export const BUILTIN_POLICY_OPS_AGENT_ID = 'huntian';

const DESCRIPTORS: Record<AgentBackend, BackendDescriptor> = {
  'policy-ops': {
    backend: 'policy-ops',
    agentId: BUILTIN_POLICY_OPS_AGENT_ID,
    displayName: '浑天 huntian-AI',
    description: 'Policy-executing operations agent',
    label: 'policy-ops',
    ownsModelCall: true,
    supportsTools: true,
    supportsApproval: true,
    mergesUserGoal: true,
    scopedSecretRedaction: true,
    isExternalAgent: false,
  },
  'external-sdk': {
    backend: 'external-sdk',
    label: 'external-sdk',
    ownsModelCall: false,
    supportsTools: false,
    supportsApproval: false,
    mergesUserGoal: false,
    scopedSecretRedaction: false,
    isExternalAgent: true,
  },
};

export function getBackendDescriptor(backend: AgentBackend): BackendDescriptor {
  return DESCRIPTORS[backend];
}

export function getDescriptorForAgentId(agentId: string): BackendDescriptor | undefined {
  return Object.values(DESCRIPTORS).find(d => d.agentId === agentId);
}

export function isBuiltinAgentId(agentId: string): boolean {
  return getDescriptorForAgentId(agentId) !== undefined;
}

export function getBuiltinAgentIds(): string[] {
  return Object.values(DESCRIPTORS)
    .filter(d => d.agentId !== undefined)
    .map(d => d.agentId as string);
}

export function getBuiltinAgents(): BackendDescriptor[] {
  return Object.values(DESCRIPTORS).filter(d => d.agentId !== undefined);
}
