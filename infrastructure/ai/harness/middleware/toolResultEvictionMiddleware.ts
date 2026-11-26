import type { LanguageModelV4ToolResultOutput } from '@ai-sdk/provider';

import { previewToolResult } from '../toolResultDedup';
import type { MiddlewareBase } from './types';

export interface ToolResultEvictionOptions {
  /** Results longer than this are truncated head+tail with a marker. Default 80_000. */
  maxResultChars?: number;
  /** Replace repeat identical results with a short note. Default true. */
  dedupe?: boolean;
  /** Only dedupe results at least this long (short repeats are legitimate). Default 1024. */
  minDedupeChars?: number;
  /** Bound on the tracked content-hash set per turn. Default 1024. */
  maxTrackedHashes?: number;
}

const DEFAULT_MAX_RESULT_CHARS = 80_000;
const DEFAULT_MIN_DEDUPE_CHARS = 1024;
const DEFAULT_MAX_TRACKED_HASHES = 1024;

/** FNV-1a over UTF-16 code units, length-prefixed via the key composition. */
function fnv1a(text: string): string {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(36);
}

function outputText(output: LanguageModelV4ToolResultOutput): string | undefined {
  switch (output.type) {
    case 'text':
    case 'error-text':
      return output.value;
    case 'json':
    case 'error-json':
      try {
        return JSON.stringify(output.value);
      } catch {
        return undefined;
      }
    default:
      return undefined;
  }
}

function truncateText(text: string, maxChars: number): string {
  const headChars = Math.floor(maxChars / 2);
  const tailChars = maxChars - headChars;
  const head = text.slice(0, headChars);
  const tail = text.slice(text.length - tailChars);
  const evicted = text.length - head.length - tail.length;
  return `${head}\n[... ${evicted} characters evicted by the context budget middleware ...]\n${tail}`;
}

/**
 * Context-cost guard on executed tool results (docs/huntian/arch.md —
 * "Shipped middleware"): an 80k-char threshold with head+tail truncation,
 * plus content-hash dedup so a repeated identical large result does not
 * occupy the context twice. Complements — does not replace — the
 * toolOutputStore spill and toolResultDedup used by the executor layer.
 */
export function createToolResultEvictionMiddleware(
  options: ToolResultEvictionOptions = {},
): MiddlewareBase {
  const maxResultChars = options.maxResultChars ?? DEFAULT_MAX_RESULT_CHARS;
  const dedupe = options.dedupe ?? true;
  const minDedupeChars = options.minDedupeChars ?? DEFAULT_MIN_DEDUPE_CHARS;
  const maxTrackedHashes = options.maxTrackedHashes ?? DEFAULT_MAX_TRACKED_HASHES;
  const seenHashes = new Map<string, string>();

  return {
    name: 'tool-result-eviction',
    async onActing(ctx, next) {
      const outcome = await next();
      const text = outputText(outcome.output);
      if (text == null) return outcome;

      if (dedupe && text.length >= minDedupeChars) {
        const key = `${ctx.call.toolName}#${text.length}#${fnv1a(text)}`;
        if (seenHashes.has(key)) {
          const note = `[evicted] Identical ${text.length}-character result already returned by ${ctx.call.toolName} earlier in this turn.`;
          return {
            output: outcome.isError
              ? { type: 'error-text', value: note }
              : { type: 'text', value: note },
            isError: outcome.isError,
            preview: note,
          };
        }
        if (seenHashes.size >= maxTrackedHashes) {
          const oldest = seenHashes.keys().next();
          if (!oldest.done) seenHashes.delete(oldest.value);
        }
        seenHashes.set(key, ctx.call.toolName);
      }

      if (text.length > maxResultChars) {
        const truncated = truncateText(text, maxResultChars);
        const isError = outcome.isError || outcome.output.type === 'error-text' || outcome.output.type === 'error-json';
        return {
          output: isError
            ? { type: 'error-text', value: truncated }
            : { type: 'text', value: truncated },
          isError: outcome.isError,
          preview: previewToolResult(truncated),
        };
      }

      return outcome;
    },
  };
}
