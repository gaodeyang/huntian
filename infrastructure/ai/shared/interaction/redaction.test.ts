import test from 'node:test';
import assert from 'node:assert/strict';

import { setReversibleModelPrivacy } from '../../harness/modelSecretRedaction';
import { clearInteractionAudit, getInteractionAuditRecords } from './audit';
import {
  INTERACTION_SECRET_MASK,
  clearAllInteractions,
  registerExternalInteraction,
  requestInteraction,
  resolveInteraction,
  sanitizeInteractionAnswer,
  type InteractionAnswer,
  type InteractionRequest,
} from './gate';

// --- helpers -----------------------------------------------------------------

let idCounter = 0;
function nextId(prefix: string): string {
  idCounter += 1;
  return `${prefix}-${Date.now()}-${idCounter}`;
}

function secretQuestionRequest(chatSessionId = 'chat-r'): InteractionRequest {
  return {
    interactionId: nextId('int-secret'),
    kind: 'select',
    source: 'codex-app-server',
    chatSessionId,
    title: 'credentials needed',
    persistence: 'turn',
    timeoutMs: 60_000,
    questions: [
      { id: 'pw', question: 'Passphrase', isSecret: true, options: null },
      { id: 'mode', question: 'Mode', options: [{ label: 'safe', description: '' }] },
    ],
  };
}

function sanitize(
  request: InteractionRequest,
  partial: Omit<InteractionAnswer, 'interactionId' | 'answeredAt'>,
): InteractionAnswer {
  return sanitizeInteractionAnswer(request, {
    interactionId: request.interactionId,
    answeredAt: Date.now(),
    ...partial,
  });
}

// --- declared secret fields are masked ------------------------------------------

test('isSecret question answers are masked before the answer is model-bound', async () => {
  clearAllInteractions();
  const request = secretQuestionRequest();
  const promise = requestInteraction(request);

  resolveInteraction({
    interactionId: request.interactionId,
    status: 'answered',
    answers: { pw: { answers: ['hunter2'] }, mode: { answers: ['safe'] } },
    answeredAt: 0,
  });

  const answer = await promise;
  assert.deepEqual(answer.answers?.pw, { answers: [INTERACTION_SECRET_MASK] });
  assert.deepEqual(answer.answers?.mode, { answers: ['safe'] });
  assert.ok(!JSON.stringify(answer).includes('hunter2'));
  clearAllInteractions();
});

test('external backends receive the raw answer — masking only guards the model path', () => {
  clearAllInteractions();
  const request = secretQuestionRequest();
  const received: InteractionAnswer[] = [];
  registerExternalInteraction(request, (answer) => received.push(answer));

  resolveInteraction({
    interactionId: request.interactionId,
    status: 'answered',
    answers: { pw: { answers: ['hunter2'] }, mode: { answers: ['safe'] } },
    answeredAt: 0,
  });

  assert.equal(received.length, 1);
  assert.deepEqual(received[0].answers?.pw, { answers: ['hunter2'] });
  clearAllInteractions();
});

test('JSON-Schema form fields with format=password are masked', async () => {
  clearAllInteractions();
  const request: InteractionRequest = {
    interactionId: nextId('int-form'),
    kind: 'form',
    source: 'huntian',
    chatSessionId: 'chat-r',
    title: 'login',
    persistence: 'turn',
    timeoutMs: 60_000,
    schema: {
      type: 'object',
      properties: {
        username: { type: 'string' },
        password: { type: 'string', format: 'password' },
      },
      required: ['username', 'password'],
    },
  };
  const promise = requestInteraction(request);

  resolveInteraction({
    interactionId: request.interactionId,
    status: 'answered',
    value: { username: 'root', password: 's3cr3t' },
    answeredAt: 0,
  });

  const answer = await promise;
  const value = answer.value as Record<string, unknown>;
  assert.equal(value.username, 'root');
  assert.equal(value.password, INTERACTION_SECRET_MASK);
  clearAllInteractions();
});

// --- pattern redaction ------------------------------------------------------------

test('secret-looking values are redacted like tool results', () => {
  const request = secretQuestionRequest();
  request.questions = [];

  const answer = sanitize(request, {
    status: 'answered',
    value: 'password=hunter2 and more text',
    note: 'my token is ghp_ABCDEFGHIJKLMNOPQRSTUV1234',
  });

  assert.ok(!(answer.value as string).includes('hunter2'));
  assert.ok((answer.value as string).includes('[REDACTED]'));
  assert.ok(!(answer.note as string).includes('ghp_'));
  assert.ok((answer.note as string).includes('[REDACTED]'));
});

test('secret-named keys inside form values are redacted wholesale', () => {
  const request = secretQuestionRequest();
  const answer = sanitize(request, {
    status: 'answered',
    value: { apiKey: 'abc123', user: 'root' },
  });
  const value = answer.value as Record<string, unknown>;
  assert.equal(value.apiKey, '[REDACTED]');
  assert.equal(value.user, 'root');
});

// --- audit ------------------------------------------------------------------------

test('the audit record stores the sanitized answer, never the plaintext', async () => {
  clearAllInteractions();
  clearInteractionAudit();
  const request = secretQuestionRequest('chat-audit');
  const promise = requestInteraction(request);

  resolveInteraction({
    interactionId: request.interactionId,
    status: 'answered',
    answers: { pw: { answers: ['hunter2'] }, mode: { answers: ['safe'] } },
    answeredAt: 0,
  });
  await promise;

  const records = getInteractionAuditRecords('chat-audit');
  assert.equal(records.length, 1);
  const record = records[0];
  assert.equal(record.interactionId, request.interactionId);
  assert.equal(record.status, 'answered');
  assert.equal(record.kind, 'select');
  assert.equal(record.source, 'codex-app-server');
  assert.ok(!JSON.stringify(record).includes('hunter2'));
  const answers = record.answer as Record<string, { answers: string[] }>;
  assert.deepEqual(answers.pw, { answers: [INTERACTION_SECRET_MASK] });
  clearAllInteractions();
});

// --- reversible privacy --------------------------------------------------------------

test('reversible-privacy sessions bypass pattern redaction but declared secrets stay masked', async () => {
  clearAllInteractions();
  setReversibleModelPrivacy('chat-rev', true);
  try {
    const request = secretQuestionRequest('chat-rev');
    const promise = requestInteraction(request);

    resolveInteraction({
      interactionId: request.interactionId,
      status: 'answered',
      answers: { pw: { answers: ['hunter2'] }, mode: { answers: ['safe'] } },
      note: 'token ghp_ABCDEFGHIJKLMNOPQRSTUV1234',
      answeredAt: 0,
    });

    const answer = await promise;
    // The fail-closed model boundary owns this chat — patterns pass through...
    assert.ok((answer.note as string).includes('ghp_'));
    // ...but a declared secret field is still never echoed to the model.
    assert.deepEqual(answer.answers?.pw, { answers: [INTERACTION_SECRET_MASK] });
  } finally {
    setReversibleModelPrivacy('chat-rev', false);
    clearAllInteractions();
  }
});
