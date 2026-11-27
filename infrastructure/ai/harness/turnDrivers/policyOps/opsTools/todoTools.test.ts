import test from 'node:test';
import assert from 'node:assert/strict';

import {
  TODO_READ_TOOL_NAME,
  TODO_WRITE_TOOL_NAME,
  applyTodoWrite,
  createTodoReadTool,
  createTodoWriteTool,
  formatTodoList,
  normalizeTodoList,
  todoReadDeclaration,
  todoWriteDeclaration,
  validateTodoWriteInput,
  type TodoList,
  type TodoPersistence,
} from './todoTools';

type ExecuteFn = (input: unknown, options: { toolCallId: string }) => Promise<string>;

function fakePersistence(initial?: TodoList) {
  let stored: unknown = initial;
  const writes: unknown[] = [];
  const persistence: TodoPersistence = {
    read: async () => stored,
    write: async (_chatSessionId, todo) => {
      writes.push(todo);
      stored = todo;
    },
  };
  return { persistence, writes, current: () => stored };
}

test('validateTodoWriteInput rejects a missing title and a bad status', () => {
  assert.deepEqual(validateTodoWriteInput({ items: [] }), []);
  assert.match(validateTodoWriteInput({ items: [{ title: '' }] })[0], /title is required/);
  assert.match(
    validateTodoWriteInput({ items: [{ title: 'x', status: 'wat' as never }] })[0],
    /status must be pending, in_progress or done/,
  );
  assert.match(validateTodoWriteInput({ items: 'nope' as never })[0], /items must be an array/);
});

test('applyTodoWrite replaces the list by default', () => {
  const current: TodoList = { items: [{ id: 'a', title: 'old', status: 'done' }], updatedAt: 1 };
  const next = applyTodoWrite(current, { items: [{ title: 'new' }] }, 42);
  assert.equal(next.items.length, 1);
  assert.equal(next.items[0].title, 'new');
  assert.equal(next.items[0].status, 'pending');
  assert.equal(next.updatedAt, 42);
});

test('applyTodoWrite in merge mode updates the named ids and keeps the rest', () => {
  const current: TodoList = {
    items: [
      { id: 'a', title: 'one', status: 'pending' },
      { id: 'b', title: 'two', status: 'pending' },
    ],
    updatedAt: 1,
  };
  const next = applyTodoWrite(
    current,
    { items: [{ id: 'a', title: 'one', status: 'done' }, { title: 'three' }], mode: 'merge' },
    7,
  );
  assert.equal(next.items.length, 3);
  assert.equal(next.items[0].status, 'done');
  assert.equal(next.items[1].title, 'two');
  assert.equal(next.items[2].title, 'three');
});

test('normalizeTodoList drops malformed entries and repairs ids', () => {
  const list = normalizeTodoList({
    items: [
      { title: 'good', status: 'done' },
      { title: '   ' },
      { id: 'kept', title: 'kept title' },
      'nonsense',
    ],
    updatedAt: 5,
  });
  assert.equal(list.items.length, 2);
  assert.equal(list.items[0].status, 'done');
  assert.equal(list.items[1].id, 'kept');
  assert.equal(list.updatedAt, 5);
  assert.deepEqual(normalizeTodoList(undefined), { items: [], updatedAt: 0 });
});

test('formatTodoList marks the item states', () => {
  const text = formatTodoList({
    items: [
      { id: 'a', title: 'done thing', status: 'done' },
      { id: 'b', title: 'running thing', status: 'in_progress' },
      { id: 'c', title: 'todo thing', status: 'pending' },
    ],
    updatedAt: 1,
  });
  assert.match(text, /\[x\] done thing \(a\)/);
  assert.match(text, /\[>\] running thing \(b\)/);
  assert.match(text, /\[ \] todo thing \(c\)/);
  assert.equal(formatTodoList({ items: [], updatedAt: 0 }), 'The todo list is empty.');
});

test('todo_write persists the list and todo_read returns it', async () => {
  const { persistence, writes } = fakePersistence();
  const write = createTodoWriteTool({ chatSessionId: 'chat-1', persistence, now: () => 99 });
  const read = createTodoReadTool({ chatSessionId: 'chat-1', persistence });
  const writeExecute = write.execute as unknown as ExecuteFn;
  const readExecute = read.execute as unknown as ExecuteFn;

  const written = await writeExecute(
    { items: [{ id: 's1', title: 'check nginx', status: 'in_progress' }] },
    { toolCallId: 'call-1' },
  );
  assert.match(written, /Todo list saved \(0\/1 done\)/);
  assert.match(written, /\[>\] check nginx \(s1\)/);
  assert.equal(writes.length, 1);

  const readBack = await readExecute({}, { toolCallId: 'call-2' });
  assert.match(readBack, /\[>\] check nginx \(s1\)/);
});

test('the todo list persists across writes in the session', async () => {
  const { persistence } = fakePersistence();
  const write = createTodoWriteTool({ chatSessionId: 'chat-1', persistence, now: () => 1 });
  const read = createTodoReadTool({ chatSessionId: 'chat-1', persistence });
  const writeExecute = write.execute as unknown as ExecuteFn;
  const readExecute = read.execute as unknown as ExecuteFn;

  await writeExecute({ items: [{ id: 'a', title: 'first' }] }, { toolCallId: 'call-1' });
  await writeExecute(
    { items: [{ id: 'a', title: 'first', status: 'done' }, { id: 'b', title: 'second' }], mode: 'merge' },
    { toolCallId: 'call-2' },
  );
  const readBack = await readExecute({}, { toolCallId: 'call-3' });
  assert.match(readBack, /\[x\] first \(a\)/);
  assert.match(readBack, /\[ \] second \(b\)/);
});

test('todo_write refuses an invalid payload without touching the store', async () => {
  const { persistence, writes } = fakePersistence();
  const write = createTodoWriteTool({ chatSessionId: 'chat-1', persistence });
  const writeExecute = write.execute as unknown as ExecuteFn;
  const content = await writeExecute({ items: [{ title: '' }] }, { toolCallId: 'call-1' });
  assert.match(content, /Todo list not written/);
  assert.equal(writes.length, 0);
});

test('todo_read on an empty session says so', async () => {
  const { persistence } = fakePersistence();
  const read = createTodoReadTool({ chatSessionId: 'chat-1', persistence });
  const readExecute = read.execute as unknown as ExecuteFn;
  assert.equal(await readExecute({}, { toolCallId: 'call-1' }), 'The todo list is empty.');
});

test('the declarations carry the tool names and a closed schema', () => {
  const write = todoWriteDeclaration();
  assert.equal(write.type, 'function');
  assert.equal(write.name, TODO_WRITE_TOOL_NAME);
  assert.deepEqual(write.inputSchema.required, ['items']);

  const read = todoReadDeclaration();
  assert.equal(read.name, TODO_READ_TOOL_NAME);
  assert.equal(read.inputSchema.additionalProperties, false);
});
