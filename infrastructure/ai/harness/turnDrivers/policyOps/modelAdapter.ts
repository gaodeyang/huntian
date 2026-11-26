import type { ModelMessage, SystemModelMessage } from 'ai';
import type {
  LanguageModelV4CallOptions,
  LanguageModelV4Message,
  LanguageModelV4Prompt,
  LanguageModelV4ToolResultOutput,
  LanguageModelV4Usage,
  SharedV4FileData,
  SharedV4ProviderOptions,
} from '@ai-sdk/provider';

/**
 * ModelMessage[] (SDK layer, used by history replay + compaction) →
 * LanguageModelV4Prompt (provider layer, consumed by model.doStream()).
 * The SDK ships no exported converter for this direction; contract details are
 * documented in docs/huntian/provider-contract.md.
 *
 * Two asymmetries vs the streamed shapes:
 * 1. Prompt tool-call parts carry `input: unknown` (already parsed), while the
 *    stream delivers `input: string`.
 * 2. Tool results live in a separate `role: 'tool'` message with an output
 *    union, while streamed tool results carry `{result: JSONValue}`.
 */

type V4UserPart = Extract<LanguageModelV4Message, { role: 'user' }>['content'][number];
type V4AssistantPart = Extract<LanguageModelV4Message, { role: 'assistant' }>['content'][number];
type V4ToolPart = Extract<LanguageModelV4Message, { role: 'tool' }>['content'][number];

function isTaggedFileData(data: unknown): data is SharedV4FileData {
  if (typeof data !== 'object' || data === null) return false;
  const type = (data as { type?: unknown }).type;
  return type === 'data' || type === 'url' || type === 'reference' || type === 'text';
}

/** SDK file data allows bare shorthands (DataContent / URL / ProviderReference); V4 requires the tagged union. */
export function normalizeFileData(data: unknown): SharedV4FileData {
  if (data instanceof URL) return { type: 'url', url: data };
  if (isTaggedFileData(data)) return data;
  if (
    typeof data === 'object'
    && data !== null
    && !(data instanceof Uint8Array)
    && !(data instanceof ArrayBuffer)
  ) {
    return { type: 'reference', reference: data as Record<string, string> };
  }
  if (data instanceof ArrayBuffer) return { type: 'data', data: new Uint8Array(data) };
  return { type: 'data', data: data as string | Uint8Array };
}

interface SdkFileLike {
  data: unknown;
  mediaType: string;
  filename?: string;
  providerOptions?: SharedV4ProviderOptions;
}

function convertFilePart(part: SdkFileLike): V4UserPart & { type: 'file' } {
  return {
    type: 'file',
    data: normalizeFileData(part.data),
    mediaType: part.mediaType,
    ...(part.filename ? { filename: part.filename } : {}),
    ...(part.providerOptions ? { providerOptions: part.providerOptions } : {}),
  };
}

function convertUserContent(content: unknown): Array<V4UserPart> {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  const parts: Array<V4UserPart> = [];
  for (const part of content as Array<Record<string, unknown> & { type: string }>) {
    switch (part.type) {
      case 'text':
        parts.push({
          type: 'text',
          text: part.text as string,
          ...(part.providerOptions
            ? { providerOptions: part.providerOptions as SharedV4ProviderOptions }
            : {}),
        });
        break;
      case 'image':
        // Deprecated SDK shape; providers only understand file parts.
        parts.push(convertFilePart({
          data: part.image,
          mediaType: (part.mediaType as string) ?? 'image',
          providerOptions: part.providerOptions as SdkFileLike['providerOptions'],
        }));
        break;
      case 'file':
        parts.push(convertFilePart(part as unknown as SdkFileLike));
        break;
      default:
        break;
    }
  }
  return parts;
}

function convertToolResultPart(part: Record<string, unknown>): V4AssistantPart & { type: 'tool-result' } {
  return {
    type: 'tool-result',
    toolCallId: part.toolCallId as string,
    toolName: part.toolName as string,
    output: part.output as LanguageModelV4ToolResultOutput,
    ...(part.providerOptions
      ? { providerOptions: part.providerOptions as SharedV4ProviderOptions }
      : {}),
  };
}

function convertAssistantContent(content: unknown): Array<V4AssistantPart> {
  if (typeof content === 'string') return [{ type: 'text', text: content }];
  const parts: Array<V4AssistantPart> = [];
  for (const part of content as Array<Record<string, unknown> & { type: string }>) {
    switch (part.type) {
      case 'text':
      case 'reasoning':
      case 'custom':
        parts.push(part as unknown as V4AssistantPart);
        break;
      case 'reasoning-file':
        parts.push({
          type: 'reasoning-file',
          data: normalizeFileData(part.data),
          mediaType: part.mediaType as string,
          ...(part.providerOptions
            ? { providerOptions: part.providerOptions as SharedV4ProviderOptions }
            : {}),
        } as V4AssistantPart);
        break;
      case 'file':
        parts.push(convertFilePart(part as unknown as SdkFileLike) as V4AssistantPart);
        break;
      case 'tool-call':
        // Prompt-side tool-call input is already parsed (`unknown`); pass through.
        parts.push({
          type: 'tool-call',
          toolCallId: part.toolCallId as string,
          toolName: part.toolName as string,
          input: part.input,
          ...(part.providerExecuted ? { providerExecuted: true } : {}),
          ...(part.providerOptions
            ? { providerOptions: part.providerOptions as SharedV4ProviderOptions }
            : {}),
        });
        break;
      case 'tool-result':
        parts.push(convertToolResultPart(part));
        break;
      default:
        // tool-approval-request and unknown parts are not replayable client-side.
        break;
    }
  }
  return parts;
}

function convertToolContent(content: unknown): Array<V4ToolPart> {
  const parts: Array<V4ToolPart> = [];
  for (const part of content as Array<Record<string, unknown> & { type: string }>) {
    if (part.type === 'tool-result') {
      parts.push(convertToolResultPart(part) as V4ToolPart);
    } else if (part.type === 'tool-approval-response') {
      parts.push({
        type: 'tool-approval-response',
        approvalId: part.approvalId as string,
        approved: part.approved as boolean,
        ...(typeof part.reason === 'string' ? { reason: part.reason } : {}),
        ...(part.providerOptions
          ? { providerOptions: part.providerOptions as SharedV4ProviderOptions }
          : {}),
      } as V4ToolPart);
    }
  }
  return parts;
}

export function convertModelMessagesToV4Prompt(messages: ModelMessage[]): LanguageModelV4Prompt {
  const prompt: LanguageModelV4Message[] = [];
  for (const message of messages) {
    const providerOptions = message.providerOptions;
    switch (message.role) {
      case 'system':
        prompt.push({
          role: 'system',
          content: message.content,
          ...(providerOptions ? { providerOptions } : {}),
        });
        break;
      case 'user':
        prompt.push({
          role: 'user',
          content: convertUserContent(message.content),
          ...(providerOptions ? { providerOptions } : {}),
        } as LanguageModelV4Message);
        break;
      case 'assistant':
        prompt.push({
          role: 'assistant',
          content: convertAssistantContent(message.content),
          ...(providerOptions ? { providerOptions } : {}),
        } as LanguageModelV4Message);
        break;
      case 'tool':
        prompt.push({
          role: 'tool',
          content: convertToolContent(message.content),
          ...(providerOptions ? { providerOptions } : {}),
        } as LanguageModelV4Message);
        break;
      default:
        break;
    }
  }
  return prompt;
}

export function buildV4SystemMessages(
  instructions: string | SystemModelMessage[],
): LanguageModelV4Message[] {
  if (typeof instructions === 'string') {
    return instructions ? [{ role: 'system', content: instructions }] : [];
  }
  return instructions.map(message => ({
    role: 'system' as const,
    content: message.content,
    ...(message.providerOptions ? { providerOptions: message.providerOptions } : {}),
  }));
}

export interface FlatUsage {
  promptTokens: number;
  cachedPromptTokens?: number;
  completionTokens: number;
  reasoningTokens?: number;
  totalTokens: number;
}

/** V4 usage leaves are `number | undefined`; AgentEvent usage fields are flat numbers. */
export function mapV4Usage(usage: LanguageModelV4Usage): FlatUsage {
  const promptTokens = usage.inputTokens.total ?? 0;
  const completionTokens = usage.outputTokens.total ?? 0;
  return {
    promptTokens,
    cachedPromptTokens: usage.inputTokens.cacheRead ?? undefined,
    completionTokens,
    reasoningTokens: usage.outputTokens.reasoning ?? undefined,
    totalTokens: promptTokens + completionTokens,
  };
}

export function buildCallOptions(input: {
  systemInstructions: string | SystemModelMessage[];
  messages: ModelMessage[];
  tools?: LanguageModelV4CallOptions['tools'];
  abortSignal?: AbortSignal;
  maxOutputTokens?: number;
  temperature?: number;
  topP?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  providerOptions?: LanguageModelV4CallOptions['providerOptions'];
}): LanguageModelV4CallOptions {
  return {
    prompt: [
      ...buildV4SystemMessages(input.systemInstructions),
      ...convertModelMessagesToV4Prompt(input.messages),
    ],
    ...(input.tools?.length ? { tools: input.tools, toolChoice: { type: 'auto' as const } } : {}),
    ...(input.maxOutputTokens != null ? { maxOutputTokens: input.maxOutputTokens } : {}),
    ...(input.temperature != null ? { temperature: input.temperature } : {}),
    ...(input.topP != null ? { topP: input.topP } : {}),
    ...(input.frequencyPenalty != null ? { frequencyPenalty: input.frequencyPenalty } : {}),
    ...(input.presencePenalty != null ? { presencePenalty: input.presencePenalty } : {}),
    ...(input.providerOptions ? { providerOptions: input.providerOptions } : {}),
    includeRawChunks: true,
    ...(input.abortSignal ? { abortSignal: input.abortSignal } : {}),
  };
}
