import test from 'node:test';
import assert from 'node:assert/strict';

import {
  ASK_USER_TOOL_NAME,
  askUserDeclaration,
  askUserResultContent,
  createAskUserTool,
  type AskUserToolInput,
} from './askUserTool';
import type {
  InteractionAnswer,
  InteractionRequest,
} from '../../../../shared/interaction/types';

type ExecuteFn = (input: AskUserToolInput, options: { toolCallId: string }) => Promise<string>;

function setup(answerOverride?: Partial<InteractionAnswer>) {
  const requests: InteractionRequest[] = [];
  const requestInteraction = async (request: InteractionRequest): Promise<InteractionAnswer> => {
    requests.push(request);
    return {
      interactionId: request.interactionId,
      status: 'answered',
      value: 'nginx',
      answeredAt: 1_700_000_000_000,
      ...answerOverride,
    };
  };
  const askUser = createAskUserTool({
    chatSessionId: 'chat-9',
    turnId: 'turn-3',
    scope: { sessionId: 'sess-1', hostId: 'host-1' },
    requestInteraction,
  });
  const execute = askUser.execute as unknown as ExecuteFn;
  return { requests, execute };
}

test('ask_user builds the gate request from the tool input', async () => {
  const { requests, execute } = setup();
  const content = await execute(
    {
      question: 'Which service should I restart?',
      why: 'Two services match the description.',
      kind: 'select',
      options: [
        { value: 'nginx', label: 'Nginx', description: 'web tier' },
        { label: 'Redis' },
      ],
      allowOther: true,
      allowDefer: false,
    },
    { toolCallId: 'call-1' },
  );

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.interactionId, 'int_call-1');
  assert.equal(request.kind, 'select');
  assert.equal(request.source, 'huntian');
  assert.equal(request.backend, 'policy-ops');
  assert.equal(request.chatSessionId, 'chat-9');
  assert.equal(request.turnId, 'turn-3');
  assert.equal(request.toolCallId, 'call-1');
  assert.equal(request.toolName, ASK_USER_TOOL_NAME);
  assert.equal(request.title, 'Which service should I restart?');
  assert.equal(request.why, 'Two services match the description.');
  // Options without an explicit value fall back to the label — the wire value
  // the model receives must always be stable and non-empty.
  assert.deepEqual(request.options, [
    { value: 'nginx', label: 'Nginx', description: 'web tier' },
    { value: 'Redis', label: 'Redis' },
  ]);
  assert.equal(request.allowOther, true);
  assert.equal(request.persistence, 'turn');
  assert.equal(request.allowDefer, false);
  assert.deepEqual(request.scope, { sessionId: 'sess-1', hostId: 'host-1' });

  assert.deepEqual(JSON.parse(content), { status: 'answered', value: 'nginx' });
});

test('ask_user defaults to a deferrable form and omits unused fields', async () => {
  const { requests, execute } = setup();
  await execute({ question: 'What is the target directory?' }, { toolCallId: 'call-2' });

  const request = requests[0];
  assert.equal(request.kind, 'form');
  assert.equal(request.allowDefer, true);
  assert.equal('options' in request, false);
  assert.equal('allowOther' in request, false);
  assert.equal('schema' in request, false);
  assert.equal('why' in request, false);
});

test('ask_user propagates schema for form questions and omits absent deps', async () => {
  const requests: InteractionRequest[] = [];
  const requestInteraction = async (request: InteractionRequest): Promise<InteractionAnswer> => {
    requests.push(request);
    return { interactionId: request.interactionId, status: 'skipped', answeredAt: 1 };
  };
  const askUser = createAskUserTool({ chatSessionId: 'global', requestInteraction });
  const execute = askUser.execute as unknown as ExecuteFn;
  const schema = { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] };
  const content = await execute(
    { question: 'Where should I look?', kind: 'form', schema },
    { toolCallId: 'call-3' },
  );

  const request = requests[0];
  assert.deepEqual(request.schema, schema);
  assert.equal('turnId' in request, false);
  assert.equal('scope' in request, false);
  assert.match(content, /skipped this question/);
});

test('askUserResultContent maps every status to model-facing guidance', () => {
  const base = { interactionId: 'int-1', answeredAt: 1 };

  assert.deepEqual(
    JSON.parse(askUserResultContent({
      ...base,
      status: 'answered',
      value: 'redis',
      note: 'it is flaky tonight',
    })),
    { status: 'answered', value: 'redis', note: 'it is flaky tonight' },
  );
  assert.deepEqual(
    JSON.parse(askUserResultContent({
      ...base,
      status: 'answered',
      answers: { q1: { answers: ['option-a'] } },
    })),
    { status: 'answered', answers: { q1: { answers: ['option-a'] } } },
  );
  // No note key when the user did not type one.
  const answered = JSON.parse(askUserResultContent({ ...base, status: 'answered', value: 'x' })) as Record<string, unknown>;
  assert.equal('note' in answered, false);

  assert.equal(
    askUserResultContent({ ...base, status: 'skipped' }),
    'The user skipped this question. Proceed with your best default and state the assumption you made.',
  );
  assert.equal(
    askUserResultContent({ ...base, status: 'deferred' }),
    'The user chose to answer later; the question is parked. Do not assume an answer — continue with work that does not depend on it.',
  );
  assert.equal(
    askUserResultContent({ ...base, status: 'timeout' }),
    'The user did not answer within the time limit. Proceed with your best default and state the assumption you made.',
  );
  assert.equal(
    askUserResultContent({ ...base, status: 'cancelled' }),
    'The interaction was cancelled because the turn is stopping.',
  );
});

test('askUserDeclaration exposes a provider-layer function tool', () => {
  const declaration = askUserDeclaration();
  assert.equal(declaration.type, 'function');
  assert.equal(declaration.name, ASK_USER_TOOL_NAME);
  assert.ok(declaration.description.includes('Ask the user a question'));
  const schema = declaration.inputSchema as { required: string[]; additionalProperties: boolean };
  assert.deepEqual(schema.required, ['question']);
  assert.equal(schema.additionalProperties, false);
});

test('ask_user validates an A2UI surface through the official processor and returns the action payload', async () => {
  const { requests, execute } = setup({
    value: { action: { name: 'apply', sourceComponentId: 'go' }, values: { port: 9090 } },
  });
  const content = await execute(
    {
      question: 'Confirm the nginx deployment',
      surface: {
        components: [
          { id: 'root', component: 'Column', children: ['port', 'go'] },
          { id: 'port', component: 'TextField', label: 'Port', value: { '@path': '/defaults/port' } },
          { id: 'gotext', component: 'Text', text: 'Apply' },
          { id: 'go', component: 'Button', child: 'gotext', action: { event: { name: 'apply' } } },
        ],
        dataModel: { defaults: { port: 8080 } },
      },
    },
    { toolCallId: 'call-a2ui' },
  );

  assert.equal(requests.length, 1);
  const request = requests[0];
  assert.equal(request.kind, 'a2ui');
  assert.equal((request.surface?.components as unknown[] | undefined)?.length, 4);
  assert.deepEqual(request.surface?.dataModel, { defaults: { port: 8080 } });
  assert.match(content, /"action"/);
  assert.match(content, /"apply"/);
});

test('an invalid surface raises no card and reports the exact errors to the model', async () => {
  const { requests, execute } = setup();
  for (const bad of [
    { components: [] },
    { components: [{ id: 'a', component: 'iframe', src: 'https://evil' }] },
    { components: Array.from({ length: 41 }, (_, i) => ({ id: 't' + i, component: 'Text', text: 'x' })) },
    { components: 'nope' },
  ]) {
    const content = await execute({ question: 'q', surface: bad }, { toolCallId: 'call-bad' });
    assert.match(content, /Surface rejected/, JSON.stringify(bad));
  }
  const mixed = await execute(
    { question: 'q', surface: { components: [{ id: 'r', component: 'Text', text: 'x' }, { id: 'b', component: 'Button', child: 'r', action: { event: { name: 'go' } } }] }, options: [{ label: 'x' }] },
    { toolCallId: 'call-mixed' },
  );
  assert.match(mixed, /take no options or schema/);
  assert.equal(requests.length, 0);
});
