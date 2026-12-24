/**
 * `ask_user` — the model-facing question tool (docs/huntian/interactions.md §5.1).
 *
 * Harness-local meta tool: it is NOT a catalog capability, so codegen never
 * sees it and no other agent surface gains an interaction tool. The execute
 * awaits the generic gate; because the tool returns normally, the loop writes
 * an ordinary tool-result and the tool_use/tool_result pairing invariant is
 * preserved (same reason the approval gate awaits inside execute).
 */

import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';
import type { AgentToolsBundle } from '../../../capabilityTools';
import { requestInteraction as defaultRequestInteraction } from '../../../../shared/interaction/gate';
import type {
  InteractionAnswer,
  InteractionRequest,
  InteractionScope,
} from '../../../../shared/interaction/types';
import { globalOpsPlanStore, type OpsPlanStore } from '../../../policy/planStore';
import {
  checkSurfaceBudget,
  validateSurface,
  type AskUserSurfaceInput,
} from './a2uiSurface';

export const ASK_USER_TOOL_NAME = 'ask_user';

export interface AskUserToolInput {
  question: string;
  why?: string;
  kind?: 'select' | 'multiselect' | 'form' | 'a2ui';
  options?: Array<{ value?: string; label: string; description?: string }>;
  allowOther?: boolean;
  schema?: Record<string, unknown>;
  allowDefer?: boolean;
  /** A2UI declarative surface — implies kind "a2ui"; validated before any card is raised. */
  surface?: { components?: unknown; dataModel?: unknown };
}

const ASK_USER_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    question: {
      type: 'string',
      description: 'The question shown to the user, in the conversation language.',
    },
    why: {
      type: 'string',
      description: 'Why this question matters for the current task. Shown to the user verbatim.',
    },
    kind: {
      type: 'string',
      enum: ['select', 'multiselect', 'form', 'a2ui'],
      description: 'select = one choice; multiselect = several choices; form = schema-driven input; a2ui = declarative surface (pass `surface`). Defaults to form.',
    },
    surface: {
      type: 'object',
      description: 'A2UI surface for kind=a2ui: a component tree over the Huntian catalog (text, heading, badge, alert, divider, row, column, textField, numberField, select, checkbox, switch, button, hostSelector) plus an optional dataModel. Props may reference dataModel values via {"@path": "/json/pointer"}. hostSelector renders the real vault host list — supply only label/multiple/required, never host data. At least one button with an action is required. Invalid trees are rejected and nothing is shown.',
      required: ['components'],
      properties: {
        components: { type: 'array', minItems: 1, items: { type: 'object' } },
        dataModel: { type: 'object' },
      },
      additionalProperties: false,
    },
    options: {
      type: 'array',
      description: 'Choices for select/multiselect. value is the stable machine value returned to you; label is what the user sees.',
      items: {
        type: 'object',
        properties: {
          value: { type: 'string' },
          label: { type: 'string' },
          description: { type: 'string' },
        },
        required: ['label'],
      },
    },
    allowOther: {
      type: 'boolean',
      description: 'Also offer a free-text "other" choice alongside options.',
    },
    schema: {
      type: 'object',
      description: 'JSON Schema for kind=form (string/number/boolean/array-of-enum fields).',
    },
    allowDefer: {
      type: 'boolean',
      description: 'Whether the user may defer the question instead of answering. Defaults to true.',
    },
  },
  required: ['question'],
  additionalProperties: false,
};

const ASK_USER_DESCRIPTION =
  'Ask the user a question and wait for the answer. Use it whenever you need a human decision to proceed safely — which service to restart, which of several hosts to target, or a missing parameter. Prefer offering concrete options over an open question. The result tells you whether the user answered, skipped, deferred, or timed out; only an "answered" result carries a real answer.';

export interface CreateAskUserToolDeps {
  chatSessionId: string;
  turnId?: string;
  scope?: InteractionScope;
  /** Injectable for tests (same injectable pattern as the approval gate). */
  requestInteraction?: typeof defaultRequestInteraction;
  /** Where deferred questions park until the next turn re-raises them (§4.6). */
  planStore?: OpsPlanStore;
  /** Subagent name shown on the card (spec.md §7) — the question lands in the parent chat. */
  badge?: string;
}

/**
 * The tool-result content per answer status (spec §5.1). Non-answered
 * statuses tell the model how to proceed instead of inventing an answer.
 */
export function askUserResultContent(answer: InteractionAnswer): string {
  switch (answer.status) {
    case 'answered':
      return JSON.stringify({
        status: 'answered',
        // Secret fields are already masked by the gate.
        ...(answer.value !== undefined ? { value: answer.value } : {}),
        ...(answer.answers ? { answers: answer.answers } : {}),
        ...(answer.note ? { note: answer.note } : {}),
      });
    case 'skipped':
      return 'The user skipped this question. Proceed with your best default and state the assumption you made.';
    case 'deferred':
      return 'The user chose to answer later; the question is parked. Do not assume an answer — continue with work that does not depend on it.';
    case 'timeout':
      return 'The user did not answer within the time limit. Proceed with your best default and state the assumption you made.';
    case 'cancelled':
      return 'The interaction was cancelled because the turn is stopping.';
  }
}

export function createAskUserTool(deps: CreateAskUserToolDeps): AgentToolsBundle['tools'][string] {
  const requestInteraction = deps.requestInteraction ?? defaultRequestInteraction;
  // The bundle record's value type is `ReturnType<typeof tool>`, which resolves
  // to an uninhabited generic; every concrete tool needs this widening cast
  // (catalog tools dodge it only because they are built behind index assignment).
  return tool({
    description: ASK_USER_DESCRIPTION,
    inputSchema: jsonSchema<AskUserToolInput>(ASK_USER_INPUT_SCHEMA),
    execute: async (input, { toolCallId }) => {
      // The A2UI trust boundary: budget limits and the OFFICIAL processor's
      // zod validation run BEFORE any card exists. A rejected surface never
      // reaches the user — the model gets the errors to fix instead.
      let surface: AskUserSurfaceInput | undefined;
      if (input.surface !== undefined) {
        if (input.options || input.schema) {
          return 'Surface questions take no options or schema. Fix the arguments and call again.';
        }
        const budgetErrors = checkSurfaceBudget(input.surface);
        if (budgetErrors.length > 0) {
          return `Surface rejected — fix these problems and call again:\n- ${budgetErrors.join('\n- ')}`;
        }
        const official = validateSurface(`surface_${toolCallId}`, input.surface);
        if (official.length > 0) {
          const messages = official.map(error => `${error.code ?? 'VALIDATION'}: ${error.message ?? 'invalid surface'}`);
          return `Surface rejected — fix these problems and call again:\n- ${messages.join('\n- ')}`;
        }
        surface = input.surface;
      }
      const kind = surface ? 'a2ui' : input.kind ?? 'form';
      const request: InteractionRequest = {
        interactionId: `int_${toolCallId}`,
        kind,
        source: 'huntian',
        backend: 'policy-ops',
        chatSessionId: deps.chatSessionId,
        ...(deps.turnId ? { turnId: deps.turnId } : {}),
        toolCallId,
        toolName: ASK_USER_TOOL_NAME,
        title: input.question,
        ...(input.why ? { why: input.why } : {}),
        ...(deps.badge ? { badge: deps.badge } : {}),
        ...(input.options
          ? {
            options: input.options.map(option => ({
              value: option.value ?? option.label,
              label: option.label,
              ...(option.description ? { description: option.description } : {}),
            })),
          }
          : {}),
        ...(input.allowOther ? { allowOther: true } : {}),
        ...(input.schema ? { schema: input.schema } : {}),
        ...(surface ? { surface } : {}),
        ...(deps.scope ? { scope: deps.scope } : {}),
        persistence: 'turn',
        allowDefer: input.allowDefer !== false,
      };
      const answer = await requestInteraction(request);
      if (answer.status === 'deferred') {
        // Parked so the next turn start re-raises it (interactions.md §4.6).
        (deps.planStore ?? globalOpsPlanStore).parkQuestion({
          interactionId: request.interactionId,
          chatSessionId: deps.chatSessionId,
          request,
          parkedAt: Date.now(),
          reissueCount: 0,
        });
      }
      return askUserResultContent(answer);
    },
  }) as AgentToolsBundle['tools'][string];
}

/** Provider-layer declaration so the self-written loop offers ask_user to the model. */
export function askUserDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: ASK_USER_TOOL_NAME,
    description: ASK_USER_DESCRIPTION,
    inputSchema: ASK_USER_INPUT_SCHEMA,
  };
}
