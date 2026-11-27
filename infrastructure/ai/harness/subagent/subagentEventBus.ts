import type { SubagentEvent, SubagentEventBus } from './types';

/**
 * The in-process bus for subagent lifecycle events.
 *
 * A handler that throws must not take the child's run down with it, so each
 * handler is isolated: the failure is logged and the remaining handlers still
 * run.
 */
export function createSubagentEventBus(): SubagentEventBus {
  const handlers = new Set<(event: SubagentEvent) => void>();
  return {
    on(handler) {
      handlers.add(handler);
      return () => {
        handlers.delete(handler);
      };
    },
    emit(event) {
      for (const handler of [...handlers]) {
        try {
          handler(event);
        } catch (error) {
          console.warn(
            `[huntian-AI] subagent event handler failed for ${event.type}:`,
            error instanceof Error ? error.message : String(error),
          );
        }
      }
    },
  };
}
