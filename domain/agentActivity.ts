export type AgentActivityStatus = 'running' | 'completed' | 'failed';
export type AgentFileChangeKind = 'add' | 'delete' | 'update';

export type AgentActivity =
  | {
      id: string;
      type: 'file_change';
      status: Exclude<AgentActivityStatus, 'running'>;
      changes: Array<{ path: string; kind: AgentFileChangeKind }>;
    }
  | {
      id: string;
      type: 'web_search';
      status: Exclude<AgentActivityStatus, 'failed'>;
      query: string;
    }
  | {
      id: string;
      type: 'plan_update';
      status: Exclude<AgentActivityStatus, 'failed'>;
      items: Array<{ text: string; completed: boolean }>;
    }
  | {
      id: string;
      type: 'subagent';
      status: AgentActivityStatus;
      /** The child agent's role name. */
      name: string;
      /** The task the child was given. */
      task: string;
      /** The child's report, present once it finished. */
      result?: string;
    }
  | {
      id: string;
      type: 'warning';
      status: 'completed';
      message: string;
    };

export interface AgentUsage {
  inputTokens: number;
  cachedInputTokens?: number;
  outputTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
  estimated?: boolean;
}

/**
 * Merges an activity into the list, replacing the one with the same id.
 * The order of the untouched activities is preserved.
 */
export function upsertAgentActivity(
  activities: AgentActivity[] | undefined,
  nextActivity: AgentActivity,
): AgentActivity[] {
  const current = activities ?? [];
  const existingIndex = current.findIndex((activity) => activity.id === nextActivity.id);
  if (existingIndex < 0) return [...current, nextActivity];
  return current.map((activity, index) => index === existingIndex ? nextActivity : activity);
}
