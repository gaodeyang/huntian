import test from 'node:test';
import assert from 'node:assert/strict';

import {
  INSTRUCTIONS_HEADER,
  createInstructionsMiddleware,
  type InstructionsInjectionSource,
} from './instructionsMiddleware';

test('the middleware appends the human-owned instructions under the header', async () => {
  const budgets: (number | undefined)[] = [];
  const source: InstructionsInjectionSource = {
    read: async (budget) => {
      budgets.push(budget);
      return '  Always ask before rebooting.\nNever touch the DB directly.  ';
    },
  };
  const middleware = createInstructionsMiddleware({ source });
  const prompt = await middleware.onSystemPrompt?.('You are the Huntian agent.');

  assert.equal(prompt, `You are the Huntian agent.\n\n${INSTRUCTIONS_HEADER}\nAlways ask before rebooting.\nNever touch the DB directly.`);
  assert.deepEqual(budgets, [undefined]);
});

test('the budget override is passed through to the store', async () => {
  const budgets: (number | undefined)[] = [];
  const source: InstructionsInjectionSource = {
    read: async (budget) => {
      budgets.push(budget);
      return 'x';
    },
  };
  const middleware = createInstructionsMiddleware({ budget: 400, source });
  await middleware.onSystemPrompt?.('base');
  assert.deepEqual(budgets, [400]);
});

test('an empty, failing or whitespace-only file leaves the prompt untouched', async () => {
  const emptySource: InstructionsInjectionSource = { read: async () => undefined };
  const empty = createInstructionsMiddleware({ source: emptySource });
  assert.equal(await empty.onSystemPrompt?.('base'), 'base');

  const blankSource: InstructionsInjectionSource = { read: async () => '   \n  ' };
  const blank = createInstructionsMiddleware({ source: blankSource });
  assert.equal(await blank.onSystemPrompt?.('base'), 'base');

  const throwingSource: InstructionsInjectionSource = {
    read: async () => {
      throw new Error('store exploded');
    },
  };
  const throwing = createInstructionsMiddleware({ source: throwingSource });
  assert.equal(await throwing.onSystemPrompt?.('base'), 'base');
});

test('the file is re-read on every turn (no cache)', async () => {
  let reads = 0;
  const source: InstructionsInjectionSource = {
    read: async () => {
      reads += 1;
      return `revision ${reads}`;
    },
  };
  const middleware = createInstructionsMiddleware({ source });
  const first = await middleware.onSystemPrompt?.('base');
  const second = await middleware.onSystemPrompt?.('base');
  assert.equal(reads, 2);
  assert.match(first ?? '', /revision 1/u);
  assert.match(second ?? '', /revision 2/u);
});
