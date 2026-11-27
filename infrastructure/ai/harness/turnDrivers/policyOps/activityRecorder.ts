import type { AgentEvent } from '../../types';
import type { AgentActivity } from '../../../../../domain/agentActivity';
import type { ChatMessage } from '../../../types';

/**
 * Records the user-visible activities of a policy-ops turn.
 *
 * The harness event stream is the source of truth; this recorder translates
 * the events a user cares about into the activity list the chat panel renders
 * (file changes, plan progress, exposed subagents).
 *
 * The recorder owns no state beyond the accumulated activities — the message
 * itself stays the source of truth, so a re-render or a persisted session
 * keeps what was already shown.
 */

export interface ActivityRecorder {
  /** Translates an event into an activity, if it has a user-visible one. */
  record(event: AgentEvent): void;
  /** Writes the accumulated activities onto the assistant message. */
  flush(): void;
}

function toActivity(event: AgentEvent): AgentActivity | undefined {
  if (event.type === 'file_change') {
    return {
      id: event.id,
      type: 'file_change',
      status: event.status === 'failed' ? 'failed' : 'completed',
      changes: event.changes,
    };
  }
  if (event.type === 'plan_update') {
    return {
      id: event.id,
      type: 'plan_update',
      status: event.status === 'completed' ? 'completed' : 'running',
      items: event.items.map(item => ({ text: item.text, completed: item.completed })),
    };
  }
  if (event.type === 'subagent_exposed') {
    return {
      id: event.id,
      type: 'subagent',
      status: event.status,
      name: event.name,
      task: event.instruction,
      ...(event.result ? { result: event.result } : {}),
    };
  }
  return undefined;
}

/** Merges the recorded activities into the message's own list, by id. */
function mergeActivities(
  existing: AgentActivity[] | undefined,
  recorded: readonly AgentActivity[],
): AgentActivity[] {
  const merged = [...(existing ?? [])];
  for (const activity of recorded) {
    const index = merged.findIndex(candidate => candidate.id === activity.id);
    if (index < 0) merged.push(activity);
    else merged[index] = activity;
  }
  return merged;
}

export function createActivityRecorder(options: {
  chatSessionId: string;
  /**
   * The message the activities belong to. A retry starts a fresh assistant
   * message, so the id is resolved at write time, not captured once.
   */
  getAssistantMsgId: () => string;
  updateMessageById: (
    chatSessionId: string,
    messageId: string,
    updater: (msg: ChatMessage) => ChatMessage,
  ) => void;
}): ActivityRecorder {
  let activities: AgentActivity[] = [];

  const flush = (): void => {
    if (activities.length === 0) return;
    const recorded = activities;
    options.updateMessageById(options.chatSessionId, options.getAssistantMsgId(), msg => ({
      ...msg,
      agentActivities: mergeActivities(msg.agentActivities, recorded),
    }));
  };

  return {
    record(event) {
      const activity = toActivity(event);
      if (!activity) return;
      const index = activities.findIndex(candidate => candidate.id === activity.id);
      if (index < 0) activities = [...activities, activity];
      else activities = activities.map((candidate, i) => (i === index ? activity : candidate));
      flush();
    },
    flush,
  };
}
