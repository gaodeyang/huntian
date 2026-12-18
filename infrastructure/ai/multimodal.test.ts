import assert from 'node:assert/strict';
import test from 'node:test';
import { prepareTurnMedia } from './multimodal';
import { buildAgentSdkMessages, createContinuationContext } from './harness/turnDrivers/messageBuilder';
import { ToolOutputStore } from './harness/toolOutputStore';
import type { ChatMessage } from './types';

const image = { mediaType: 'image/png', base64Data: btoa('pixels'), filename: 'screen.png' };
const pdf = { mediaType: 'application/pdf', base64Data: btoa('pdf bytes'), filename: 'book.pdf' };
const input = { text: '', providerId: 'local', history: [], signal: new AbortController().signal, privacy: false };
const user = (id: string): ChatMessage => ({
  id, role: 'user', content: '', timestamp: 1, attachmentProviderId: 'local', attachments: [image],
});

test('image-only turns include the pixels, a default prompt, and recent visual context', async () => {
  const history = [user('before')];
  const media = await prepareTurnMedia({ ...input, history, attachments: [image, image] });
  const messages = buildAgentSdkMessages({
    allMessages: history, media, includeCurrentUserMessage: true, trimmed: '',
    continuationContext: createContinuationContext('local', 'openai', 'model', false),
    chatSessionId: 'one', toolOutputStore: new ToolOutputStore(), fieldsByMessage: new Map(),
  });
  assert.equal(messages.length, 2);
  assert.doesNotMatch(JSON.stringify(messages[0]), /omitted from replay/);
  assert.match(JSON.stringify(messages[0]), new RegExp(image.base64Data));
  assert.match(JSON.stringify(messages[1]), /Analyze the attached/);
  assert.equal(media.current.length, 2);
});

test('visual replay is bounded, local and isolated by provider', async () => {
  const history = ['1', '2', '3', '4', '5'].map(user);
  assert.deepEqual([...(await prepareTurnMedia({ ...input, history })).history.keys()], ['5', '4', '3']);
  assert.equal((await prepareTurnMedia({ ...input, history, providerId: 'other' })).history.size, 0);
  assert.equal((await prepareTurnMedia({ ...input, history, privacy: true })).history.size, 0);
  assert.equal((await prepareTurnMedia({ ...input, history: [{ ...user('u'), attachments: [{ ...image, contentUnavailable: true }] }] })).history.size, 0);
});

test('PDF page selection passes text and image rather than raw PDF to the model', async () => {
  const media = await prepareTurnMedia({ ...input, text: '第 12 页的图', attachments: [pdf] }, {
    async pdf(bytes, options) {
      assert.equal(new TextDecoder().decode(bytes), 'pdf bytes');
      assert.equal(options.focusPage, 12);
      assert.equal(options.includeFigures, true);
      return { text: 'extracted', hasText: true, images: [{ page: 12, data: image.base64Data }] };
    },
    async office() { throw new Error('unexpected'); },
  });
  assert.match(JSON.stringify(media.current), /extracted/);
  assert.doesNotMatch(JSON.stringify(media.current), /application\/pdf/);
  assert.equal(media.current.at(-1)?.type, 'file');
});

test('privacy permits text extraction but does not send uninspectable scans or screenshots', async () => {
  const request = { ...input, privacy: true, attachments: [pdf] };
  const readers = {
    async pdf(_bytes: Uint8Array, options: { imageLimit: number }) {
      assert.equal(options.imageLimit, 0);
      return { text: '', hasText: false, images: [] };
    },
    async office() { return 'text'; },
  };
  await assert.rejects(prepareTurnMedia(request, readers), /No PDF text layer/);
  await assert.rejects(prepareTurnMedia({ ...request, attachments: [image] }), /Privacy/);
  const doc = await prepareTurnMedia({ ...request, attachments: [{ ...pdf, filename: 'slides.pptx', mediaType: 'application/octet-stream' }] }, readers);
  assert.equal(doc.current[0].type, 'text');
});

test('preserves cancellation and bounds text sent from documents', async () => {
  const signal = AbortSignal.abort();
  await assert.rejects(prepareTurnMedia({ ...input, signal, attachments: [pdf] }), { name: 'AbortError' });
  const media = await prepareTurnMedia({ ...input, attachments: [{ mediaType: 'text/plain', base64Data: btoa('x'.repeat(50000)) }] });
  assert.match(JSON.stringify(media.current), /Text truncated/);
  await assert.rejects(prepareTurnMedia({ ...input, attachments: Array(13).fill(image) }), /12 files/);
});
