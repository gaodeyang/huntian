/**
 * `todo_write` / `todo_read` — the session task list (docs/huntian/spec.md
 * §6, huntianAgent.md §sessions).
 *
 * The todo list is the model's own checklist for the work it is doing: a
 * single-session task list, deliberately separate from the cross-session
 * plan store (a plan is work the USER approves; a todo list is work the
 * MODEL tracks). It lives in `sessions/<chatSessionId>/todo.json` next to the
 * plan, written through the main-process session store so two windows never
 * clobber each other's write.
 *
 * Harness-local meta tools like ask_user: never catalog capabilities, so
 * codegen and the other agent surfaces never see them.
 */

import { jsonSchema, tool } from 'ai';
import type { JSONSchema7 } from 'json-schema';
import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';

import { huntianBridge } from '../../../../../services/huntianBridge';
import { generateId } from '../../../../aiChatStreamingSupport';
import type { CattyToolsBundle } from '../../../capabilityTools';

export const TODO_WRITE_TOOL_NAME = 'todo_write';
export const TODO_READ_TOOL_NAME = 'todo_read';

export type TodoStatus = 'pending' | 'in_progress' | 'done';

export interface TodoItem {
  id: string;
  title: string;
  status: TodoStatus;
  note?: string;
}

export interface TodoList {
  items: TodoItem[];
  updatedAt: number;
}

export interface TodoWriteItemInput {
  id?: string;
  title: string;
  status?: TodoStatus;
  note?: string;
}

export interface TodoWriteInput {
  items: TodoWriteItemInput[];
  /**
   * `replace` (default) makes the sent items the whole list. `merge` updates
   * the listed ids in place and appends the new ones, keeping the rest.
   */
  mode?: 'replace' | 'merge';
}

const TODO_WRITE_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {
    items: {
      type: 'array',
      description: 'The todo items. Each needs a title; a status defaults to "pending" and an id is generated when omitted.',
      items: {
        type: 'object',
        properties: {
          id: { type: 'string', description: 'Stable item id. Reuse it to update an existing item in merge mode.' },
          title: { type: 'string', description: 'What has to be done.' },
          status: {
            type: 'string',
            enum: ['pending', 'in_progress', 'done'],
            description: 'The item state. Defaults to "pending".',
          },
          note: { type: 'string', description: 'Optional detail: the command to run, the host, the finding.' },
        },
        required: ['title'],
      },
    },
    mode: {
      type: 'string',
      enum: ['replace', 'merge'],
      description: 'replace (default): the sent items become the whole list. merge: update the listed ids and append the new ones, keeping everything else.',
    },
  },
  required: ['items'],
  additionalProperties: false,
};

const TODO_READ_INPUT_SCHEMA: JSONSchema7 = {
  type: 'object',
  properties: {},
  additionalProperties: false,
};

const TODO_WRITE_DESCRIPTION =
  'Write your task list for this session. Keep it short and concrete: one line per step you still have to do, with the status of each. The list replaces the previous one by default; pass mode "merge" to update single items without resending everything. The list persists for the rest of the session and is your own bookkeeping — it is not a plan, and it does not ask the user for approval.';

const TODO_READ_DESCRIPTION =
  'Read your task list for this session. Returns the items you wrote with todo_write, in order, with their status. Use it to recover your checklist after a context compaction or a long tool run.';

/** The persistence seam; the main-process session store owns the file. */
export interface TodoPersistence {
  read(chatSessionId: string): Promise<unknown>;
  write(chatSessionId: string, todo: unknown): Promise<void>;
}

/** Adapts the preload surface; unavailable when the bridge methods are absent. */
export function createHuntianTodoPersistence(): TodoPersistence | undefined {
  const bridge = huntianBridge.get();
  if (!bridge) return undefined;
  const { huntianSessionGetTodo, huntianSessionSetTodo } = bridge;
  if (!huntianSessionGetTodo || !huntianSessionSetTodo) return undefined;
  return {
    read: async (chatSessionId) => {
      const result = await huntianSessionGetTodo(chatSessionId);
      return result.ok ? result.todo : undefined;
    },
    write: async (chatSessionId, todo) => {
      await huntianSessionSetTodo(chatSessionId, todo);
    },
  };
}

/** Normalizes whatever the store holds into a todo list. */
export function normalizeTodoList(raw: unknown): TodoList {
  if (!raw || typeof raw !== 'object') return { items: [], updatedAt: 0 };
  const candidate = raw as { items?: unknown; updatedAt?: unknown };
  const items: TodoItem[] = [];
  if (Array.isArray(candidate.items)) {
    for (const entry of candidate.items) {
      if (!entry || typeof entry !== 'object') continue;
      const item = entry as Partial<TodoItem>;
      if (typeof item.title !== 'string' || !item.title.trim()) continue;
      items.push({
        id: typeof item.id === 'string' && item.id ? item.id : generateId(),
        title: item.title,
        status: item.status === 'done' || item.status === 'in_progress' ? item.status : 'pending',
        ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}),
      });
    }
  }
  return {
    items,
    updatedAt: typeof candidate.updatedAt === 'number' ? candidate.updatedAt : 0,
  };
}

/** Validation errors for a `todo_write` payload. */
export function validateTodoWriteInput(input: TodoWriteInput): string[] {
  const errors: string[] = [];
  if (!Array.isArray(input.items)) {
    errors.push('items must be an array.');
    return errors;
  }
  for (const [index, item] of input.items.entries()) {
    if (!item || typeof item.title !== 'string' || !item.title.trim()) {
      errors.push(`items[${index}]: title is required.`);
      continue;
    }
    if (item.status !== undefined && item.status !== 'pending' && item.status !== 'in_progress' && item.status !== 'done') {
      errors.push(`items[${index}]: status must be pending, in_progress or done.`);
    }
    if (item.id !== undefined && typeof item.id !== 'string') {
      errors.push(`items[${index}]: id must be a string.`);
    }
  }
  return errors;
}

/** Applies a write payload to the current list and returns the new list. */
export function applyTodoWrite(
  current: TodoList,
  input: TodoWriteInput,
  now: number,
): TodoList {
  const mode = input.mode === 'merge' ? 'merge' : 'replace';
  const incoming: TodoItem[] = input.items.map(item => ({
    id: typeof item.id === 'string' && item.id ? item.id : generateId(),
    title: item.title.trim(),
    status: item.status ?? 'pending',
    ...(typeof item.note === 'string' && item.note ? { note: item.note } : {}),
  }));
  if (mode === 'replace') {
    return { items: incoming, updatedAt: now };
  }
  const merged = current.items.map(item => ({ ...item }));
  for (const item of incoming) {
    const index = merged.findIndex(existing => existing.id === item.id);
    if (index >= 0) merged[index] = item;
    else merged.push(item);
  }
  return { items: merged, updatedAt: now };
}

/** The model-facing rendering of a todo list. */
export function formatTodoList(list: TodoList): string {
  if (list.items.length === 0) return 'The todo list is empty.';
  const marker = (status: TodoStatus): string => {
    if (status === 'done') return '[x]';
    if (status === 'in_progress') return '[>]';
    return '[ ]';
  };
  return list.items
    .map(item => {
      const note = item.note ? ` — ${item.note}` : '';
      return `${marker(item.status)} ${item.title} (${item.id})${note}`;
    })
    .join('\n');
}

export interface CreateTodoToolDeps {
  chatSessionId: string;
  /** Injectable for tests; defaults to the main-process session store. */
  persistence?: TodoPersistence;
  /** Injectable clock for tests. */
  now?: () => number;
}

export function createTodoWriteTool(deps: CreateTodoToolDeps): CattyToolsBundle['tools'][string] {
  const now = deps.now ?? Date.now;
  return tool({
    description: TODO_WRITE_DESCRIPTION,
    inputSchema: jsonSchema<TodoWriteInput>(TODO_WRITE_INPUT_SCHEMA),
    execute: async (input) => {
      const errors = validateTodoWriteInput(input);
      if (errors.length > 0) {
        return `Todo list not written — fix these problems and write again:\n- ${errors.join('\n- ')}`;
      }
      const persistence = deps.persistence ?? createHuntianTodoPersistence();
      const raw = persistence ? await persistence.read(deps.chatSessionId) : undefined;
      const current = normalizeTodoList(raw);
      const next = applyTodoWrite(current, input, now());
      if (persistence) {
        try {
          await persistence.write(deps.chatSessionId, next);
        } catch {
          return 'The todo list could not be saved. It stays in this turn only — do not rely on it across turns.';
        }
      }
      const done = next.items.filter(item => item.status === 'done').length;
      return `Todo list saved (${done}/${next.items.length} done):\n${formatTodoList(next)}`;
    },
  }) as CattyToolsBundle['tools'][string];
}

export function createTodoReadTool(deps: CreateTodoToolDeps): CattyToolsBundle['tools'][string] {
  return tool({
    description: TODO_READ_DESCRIPTION,
    inputSchema: jsonSchema<Record<string, never>>(TODO_READ_INPUT_SCHEMA),
    execute: async () => {
      const persistence = deps.persistence ?? createHuntianTodoPersistence();
      const raw = persistence ? await persistence.read(deps.chatSessionId) : undefined;
      const list = normalizeTodoList(raw);
      return formatTodoList(list);
    },
  }) as CattyToolsBundle['tools'][string];
}

/** Provider-layer declarations so the self-written loop offers both tools. */
export function todoWriteDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: TODO_WRITE_TOOL_NAME,
    description: TODO_WRITE_DESCRIPTION,
    inputSchema: TODO_WRITE_INPUT_SCHEMA,
  };
}

export function todoReadDeclaration(): LanguageModelV4FunctionTool {
  return {
    type: 'function',
    name: TODO_READ_TOOL_NAME,
    description: TODO_READ_DESCRIPTION,
    inputSchema: TODO_READ_INPUT_SCHEMA,
  };
}
