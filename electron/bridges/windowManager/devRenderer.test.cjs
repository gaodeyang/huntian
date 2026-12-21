const assert = require('node:assert/strict');
const test = require('node:test');
const { loadDevRenderer } = require('./devRenderer.cjs');

const url = 'http://localhost:5173/#/settings';

test('a transient dev connection failure retries the exact renderer route', async () => {
  const urls = [];
  await loadDevRenderer({
    loadURL: async value => {
      urls.push(value);
      if (urls.length === 1) throw Object.assign(new Error('network service restarted'), { code: 'ERR_FAILED' });
    },
  }, url);
  assert.deepEqual(urls, [url, url]);
});

test('unavailable Vite never loads bundled files or retries indefinitely', async () => {
  const urls = [];
  await assert.rejects(loadDevRenderer({
    loadURL: async value => {
      urls.push(value);
      throw Object.assign(new Error('refused'), { code: 'ERR_CONNECTION_REFUSED' });
    },
  }, url), /Vite.*localhost:5173/);
  assert.deepEqual(urls, [url, url]);
});

test('navigation aborted by another navigation is not retried', async () => {
  let calls = 0;
  await assert.rejects(loadDevRenderer({
    loadURL: async () => { calls++; throw Object.assign(new Error('aborted'), { code: 'ERR_ABORTED' }); },
  }, url), /aborted/);
  assert.equal(calls, 1);
});
