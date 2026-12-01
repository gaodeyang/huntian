/**
 * Index-only memory injection (docs/huntian/huntianAgent.md §read-and-injection).
 *
 * `onReasoning` appends one system message carrying the user index and — when
 * the turn resolves to a machine — that host's index, under a single staleness
 * banner. Full bodies are NOT injected: the model pulls them on demand with
 * `memory_recall(id)` (index-then-read). The message is injected once per
 * turn; if a compaction removes it, the next step re-injects it.
 *
 * Injected memory is a hypothesis, never ground truth, and never a grant:
 * the permission engine evaluates every call independently.
 */

import type { ModelMessage } from 'ai';

import { huntianBridge } from '../../../services/huntianBridge';
import type { MiddlewareBase, ReasoningContext, ReasoningBeforeResult } from '../middleware/types';

export const MEMORY_INJECTION_BANNER =
  'Long-term memory indexes (may be stale; verify before acting). Use memory_recall(id) to read a full entry.';

export interface MemoryInjectionQuery {
  serverIp?: string;
  hostname?: string;
  hostId?: string;
  /** The machine's top-level group — the environment its memory belongs to. */
  environment?: string;
}

/** The persistence seam; the main-process store renders both index blocks. */
export interface MemoryInjectionSource {
  read(query: MemoryInjectionQuery): Promise<HuntianMemoryInjection | undefined>;
}

/** Adapts the preload surface; unavailable when the bridge method is absent. */
export function createHuntianMemoryInjectionSource(): MemoryInjectionSource | undefined {
  const bridge = huntianBridge.get();
  if (!bridge?.huntianMemoryInjection) return undefined;
  const read = bridge.huntianMemoryInjection;
  return {
    read: async (query) => {
      const result = await read(query);
      return result.ok ? result.injection : undefined;
    },
  };
}

/** True when a message carries a previous memory injection (skip re-injecting). */
export function hasMemoryInjection(messages: ModelMessage[]): boolean {
  return messages.some(message =>
    message.role === 'system'
    && typeof message.content === 'string'
    && message.content.startsWith(MEMORY_INJECTION_BANNER));
}

/**
 * The model-visible injection text, or null when every index is empty.
 * Section headings come from the store ("user", the environment's shared
 * layer, or the host partition heading with its canonical IP/hostname).
 */
export function renderMemoryInjection(injection: HuntianMemoryInjection): string | null {
  const userText = injection.user?.text?.trim();
  const environmentText = injection.environment?.text?.trim();
  const hostText = injection.host?.text?.trim();
  if (!userText && !environmentText && !hostText) return null;
  const sections: string[] = [MEMORY_INJECTION_BANNER, ''];
  if (userText) {
    sections.push('## You (user-level)', userText, '');
  }
  if (environmentText && injection.environment) {
    sections.push(`## ${injection.environment.heading}`, environmentText, '');
  }
  if (hostText && injection.host) {
    sections.push(`## ${injection.host.heading}`, hostText, '');
  }
  return sections.join('\n').trimEnd();
}

export interface CreateMemoryMiddlewareDeps {
  /** The turn's scope hints, read at injection time (single-host turns only). */
  getQuery: () => MemoryInjectionQuery;
  /** Injectable for tests; defaults to the main-process store. */
  source?: MemoryInjectionSource;
}

export function createMemoryMiddleware(deps: CreateMemoryMiddlewareDeps): MiddlewareBase {
  return {
    name: 'memory-injection',
    onReasoning: async (ctx: ReasoningContext): Promise<ReasoningBeforeResult | void> => {
      if (hasMemoryInjection(ctx.messages)) return;
      const source = deps.source ?? createHuntianMemoryInjectionSource();
      if (!source) return;
      let injection: HuntianMemoryInjection | undefined;
      try {
        injection = await source.read(deps.getQuery());
      } catch {
        return; // A failing store must never block the turn.
      }
      if (!injection) return;
      const text = renderMemoryInjection(injection);
      if (!text) return;
      return { messages: [...ctx.messages, { role: 'system', content: text }] };
    },
  };
}
