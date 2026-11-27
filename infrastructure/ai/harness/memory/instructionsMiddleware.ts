/**
 * INSTRUCTIONS.md injection (docs/huntian/huntianAgent.md §instructions).
 *
 * The human-owned standing prompt, appended to the system prompt on every
 * turn. The file is re-read each time (no cache), soft-capped by the store
 * (settings.instructionsBudget) with a visible truncation marker; the agent
 * never edits it and cannot reject it.
 */

import { huntianBridge } from '../../../services/huntianBridge';
import type { MiddlewareBase } from '../middleware/types';

export const INSTRUCTIONS_HEADER = '# User standing instructions (INSTRUCTIONS.md)';

/** The persistence seam; the main-process store owns the file and the cap. */
export interface InstructionsInjectionSource {
  read(budget?: number): Promise<string | undefined>;
}

/** Adapts the preload surface; unavailable when the bridge method is absent. */
export function createHuntianInstructionsSource(): InstructionsInjectionSource | undefined {
  const bridge = huntianBridge.get();
  if (!bridge?.huntianInstructionsInjection) return undefined;
  const read = bridge.huntianInstructionsInjection;
  return {
    read: async (budget) => {
      const result = await read(budget);
      return result.ok && typeof result.text === 'string' && result.text.trim()
        ? result.text
        : undefined;
    },
  };
}

export interface CreateInstructionsMiddlewareDeps {
  /** Overrides settings.instructionsBudget; normally left to the store. */
  budget?: number;
  /** Injectable for tests; defaults to the main-process store. */
  source?: InstructionsInjectionSource;
}

export function createInstructionsMiddleware(deps: CreateInstructionsMiddlewareDeps = {}): MiddlewareBase {
  return {
    name: 'instructions-injection',
    onSystemPrompt: async (prompt: string): Promise<string> => {
      const source = deps.source ?? createHuntianInstructionsSource();
      if (!source) return prompt;
      let text: string | undefined;
      try {
        text = await source.read(deps.budget);
      } catch {
        return prompt; // A missing/unreadable file must never block the turn.
      }
      if (!text || !text.trim()) return prompt;
      return `${prompt}\n\n${INSTRUCTIONS_HEADER}\n${text.trim()}`;
    },
  };
}
