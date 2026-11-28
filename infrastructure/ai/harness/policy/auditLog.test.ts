import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createRendererAuditLog,
  rebuildMessagesFromAudit,
  MAX_AUDIT_ARGS_CHARS,
  MAX_AUDIT_PREVIEW_CHARS,
  MAX_RECENT_RECORDS,
  type AuditBridge,
  type AuditRecord,
} from './auditLog';

const wait = (ms: number) => new Promise<void>((resolve) => { setTimeout(resolve, ms); });

class FakeAuditBridge implements AuditBridge {
  files = new Map<string, AuditRecord[]>();
  appendCount = 0;
  exportCalls: string[] = [];
  failNextAppend = false;

  async append(chatSessionId: string, records: AuditRecord[]) {
    this.appendCount += 1;
    if (this.failNextAppend) {
      this.failNextAppend = false;
      throw new Error('ipc down');
    }
    const list = this.files.get(chatSessionId) ?? [];
    list.push(...records);
    this.files.set(chatSessionId, list);
    return { ok: true, appended: records.length };
  }

  async read(chatSessionId: string) {
    return {
      ok: true,
      records: (this.files.get(chatSessionId) ?? []) as Array<Record<string, unknown>>,
    };
  }

  async exportBundle(chatSessionId: string) {
    this.exportCalls.push(chatSessionId);
    return {
      ok: true,
      filePath: `/exports/${chatSessionId}.audit.ndjson`,
      recordCount: this.files.get(chatSessionId)?.length ?? 0,
    };
  }
}

// --- seq monotonicity (spec.md §11: "seq is ordered") ---------------------------

test('records get contiguous seq and ids once the batch drains', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  const first = log.record('chat-1', { kind: 'tool-call', toolCallId: 'c1', toolName: 'terminal_execute' });
  // seq/id are provisional until the append chain drains.
  assert.equal(first.seq, -1);
  log.record('chat-1', { kind: 'tool-result', toolCallId: 'c1', resultPreview: 'ok' });
  log.record('chat-1', { kind: 'error', message: 'boom', isError: true });
  await log.flush('chat-1');

  const stored = bridge.files.get('chat-1')!;
  assert.deepEqual(stored.map(record => record.seq), [0, 1, 2]);
  assert.deepEqual(stored.map(record => record.id), [
    'audit_chat-1_0',
    'audit_chat-1_1',
    'audit_chat-1_2',
  ]);
  // The returned object is the stored object — finalized in place.
  assert.equal(first.seq, 0);
  assert.equal(stored[0].at > 0, true);
});

test('seq re-seeds from the on-disk maximum after a restart', async () => {
  const bridge = new FakeAuditBridge();
  bridge.files.set('chat-1', [
    { id: 'a', chatSessionId: 'chat-1', seq: 0, at: 1, kind: 'tool-call' },
    { id: 'b', chatSessionId: 'chat-1', seq: 1, at: 2, kind: 'tool-result' },
    // The main-side export marker carries seq -1 and must not lower the seed.
    { id: 'c', chatSessionId: 'chat-1', seq: -1, at: 3, kind: 'export' },
  ]);
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', { kind: 'plan', planId: 'plan-1', message: 'proposed' });
  await log.flush('chat-1');

  const stored = bridge.files.get('chat-1')!;
  assert.equal(stored.length, 4);
  assert.equal(stored[3].seq, 2);
  assert.equal(stored[3].id, 'audit_chat-1_2');
});

test('sessions have independent seq counters', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', { kind: 'tool-call', toolCallId: 'c1' });
  log.record('chat-2', { kind: 'tool-call', toolCallId: 'c2' });
  log.record('chat-1', { kind: 'tool-result', toolCallId: 'c1' });
  await log.flush('chat-1');
  await log.flush('chat-2');
  assert.deepEqual(bridge.files.get('chat-1')!.map(record => record.seq), [0, 1]);
  assert.deepEqual(bridge.files.get('chat-2')!.map(record => record.seq), [0]);
});

// --- redaction (spec.md §11: "records are redacted") ------------------------------

test('args, previews and messages pass through the redaction funnel', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', {
    kind: 'tool-call',
    toolCallId: 'c1',
    args: {
      command: 'mysql --password=hunter2 -e "SELECT 1"',
      password: 'plain-text-credential',
      note: 'token ghp_ABCDEFGHIJKLMNOPQRSTUVWXyz0123456789',
    },
  });
  log.record('chat-1', {
    kind: 'tool-result',
    toolCallId: 'c1',
    resultPreview: 'Authorization: Bearer abcdefghijklmnop',
    message: 'used api_key="topsecretvalue"',
  });
  await log.flush('chat-1');

  const serialized = JSON.stringify(bridge.files.get('chat-1'));
  for (const secret of ['hunter2', 'plain-text-credential', 'ghp_ABCDEFG', 'abcdefghijklmnop', 'topsecretvalue']) {
    assert.ok(!serialized.includes(secret), `secret leaked: ${secret}`);
  }
  assert.match(serialized, /\[REDACTED\]/);
  const result = bridge.files.get('chat-1')![1];
  assert.equal(result.args, undefined);
});

// --- bounded records (spec.md §11: "the log is bounded") ---------------------------

test('oversized previews and args are capped', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', {
    kind: 'tool-result',
    toolCallId: 'c1',
    resultPreview: 'x'.repeat(MAX_AUDIT_PREVIEW_CHARS + 500),
    message: 'y'.repeat(MAX_AUDIT_PREVIEW_CHARS + 500),
  });
  log.record('chat-1', {
    kind: 'tool-call',
    toolCallId: 'c2',
    args: { blob: 'z'.repeat(MAX_AUDIT_ARGS_CHARS + 500) },
  });
  await log.flush('chat-1');

  const [result, call] = bridge.files.get('chat-1')!;
  // capText slices to the max and appends a single ellipsis char.
  assert.equal(result.resultPreview!.length, MAX_AUDIT_PREVIEW_CHARS + 1);
  assert.equal(result.message!.length, MAX_AUDIT_PREVIEW_CHARS + 1);
  assert.equal(call.args, undefined);
  assert.equal(call.argsTruncated!.length, MAX_AUDIT_ARGS_CHARS + 1);
});

test('the in-memory recent ring is bounded and keeps the newest records', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  const total = MAX_RECENT_RECORDS + 50;
  for (let i = 0; i < total; i += 1) {
    log.record('chat-1', { kind: 'tool-call', toolCallId: `c${i}` });
  }
  await log.flush('chat-1');
  const recent = log.recent('chat-1');
  assert.equal(recent.length, MAX_RECENT_RECORDS);
  assert.equal(recent[recent.length - 1].toolCallId, `c${total - 1}`);
  assert.equal(bridge.files.get('chat-1')!.length, total);
});

// --- resilience ---------------------------------------------------------------------

test('a failed append consumes its seq but never kills the chain', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  bridge.failNextAppend = true;
  log.record('chat-1', { kind: 'tool-call', toolCallId: 'lost' });
  await log.flush('chat-1');
  log.record('chat-1', { kind: 'tool-call', toolCallId: 'kept' });
  await log.flush('chat-1');

  const stored = bridge.files.get('chat-1')!;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].toolCallId, 'kept');
  // seq stayed monotonic: the lost record consumed 0.
  assert.equal(stored[0].seq, 1);
});

test('clear drains pending records — the audit file outlives chat deletion', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', { kind: 'tool-call', toolCallId: 'c1' });
  log.clear('chat-1');
  assert.deepEqual(log.recent('chat-1'), []);
  await wait(10);
  assert.deepEqual(bridge.files.get('chat-1')!.map(record => record.toolCallId), ['c1']);

  // A later record re-seeds from disk instead of restarting at 0.
  log.record('chat-1', { kind: 'tool-result', toolCallId: 'c1' });
  await log.flush('chat-1');
  assert.deepEqual(bridge.files.get('chat-1')!.map(record => record.seq), [0, 1]);
});

// --- export / read -------------------------------------------------------------------

test('exportAudit flushes first and forwards the bundle location', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', { kind: 'plan', planId: 'plan-1' });
  const result = await log.exportAudit('chat-1');
  assert.equal(result.ok, true);
  assert.equal(result.filePath, '/exports/chat-1.audit.ndjson');
  assert.equal(result.recordCount, 1);
  assert.deepEqual(bridge.exportCalls, ['chat-1']);
});

test('readAudit returns the durable records', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', { kind: 'tool-call', toolCallId: 'c1', args: { command: 'uptime' } });
  const records = await log.readAudit('chat-1');
  assert.equal(records.length, 1);
  assert.equal(records[0].seq, 0);
  assert.deepEqual(records[0].args, { command: 'uptime' });
});

test('rollout records keep their fleet fields and redact the text they carry', async () => {
  const bridge = new FakeAuditBridge();
  const log = createRendererAuditLog({ bridge });
  log.record('chat-1', {
    kind: 'rollout',
    rolloutId: 'run_1',
    planId: 'plan-1',
    stepId: 's1',
    groupPath: 'prod/web',
    batch: 2,
    status: 'host-end',
    isError: true,
    durationMs: 40,
    target: { hostId: 'web-1', hostname: '10.0.0.10' },
    message: 'web-01 ended failed: curl -H "Authorization: Bearer abcdefghijklmnop" /health exited 22',
  });
  await log.flush('chat-1');

  const [record] = bridge.files.get('chat-1')!;
  assert.equal(record.kind, 'rollout');
  assert.equal(record.rolloutId, 'run_1');
  assert.equal(record.groupPath, 'prod/web');
  assert.equal(record.batch, 2);
  assert.equal(record.status, 'host-end');
  assert.equal(record.isError, true);
  assert.equal(record.durationMs, 40);
  assert.deepEqual(record.target, { hostId: 'web-1', hostname: '10.0.0.10' });
  // A health probe can carry a credential; it is redacted like any other text.
  assert.ok(!record.message!.includes('abcdefghijklmnop'), 'the bearer token leaked into the audit');
  assert.match(record.message!, /\[REDACTED\]/);
});

// --- replay (plan §4.8: rebuild a transcript from the audit) ---------------------------

test('replaying an audit skips rollout records — they are not model messages', () => {
  const records: AuditRecord[] = [
    { id: '1', chatSessionId: 'chat-1', seq: 0, at: 1, kind: 'tool-call', toolCallId: 'c1', toolName: 'terminal_execute', args: { command: 'uptime' } },
    { id: '2', chatSessionId: 'chat-1', seq: 1, at: 2, kind: 'rollout', rolloutId: 'run_1', status: 'host-start', batch: 0 },
    { id: '3', chatSessionId: 'chat-1', seq: 2, at: 3, kind: 'tool-result', toolCallId: 'c1', resultPreview: 'up 3 days' },
    { id: '4', chatSessionId: 'chat-1', seq: 3, at: 4, kind: 'rollout', rolloutId: 'run_1', status: 'completed' },
  ];
  assert.equal(rebuildMessagesFromAudit(records).length, 2);
});

test('rebuildMessagesFromAudit pairs calls with results and flags missing ones', () => {
  const records: AuditRecord[] = [
    { id: '1', chatSessionId: 'chat-1', seq: 0, at: 1, kind: 'plan', planId: 'plan-1' },
    { id: '2', chatSessionId: 'chat-1', seq: 1, at: 2, kind: 'tool-call', toolCallId: 'c1', toolName: 'terminal_execute', args: { command: 'uptime' } },
    { id: '3', chatSessionId: 'chat-1', seq: 2, at: 3, kind: 'permission-decision', toolCallId: 'c1', decision: { behavior: 'allow', reason: 'mode' } },
    { id: '4', chatSessionId: 'chat-1', seq: 3, at: 4, kind: 'tool-result', toolCallId: 'c1', toolName: 'terminal_execute', resultPreview: 'up 3 days' },
    { id: '5', chatSessionId: 'chat-1', seq: 4, at: 5, kind: 'tool-call', toolCallId: 'c2', toolName: 'sftp_put' },
    // An orphan result without a call is ignored.
    { id: '6', chatSessionId: 'chat-1', seq: 5, at: 6, kind: 'tool-result', toolCallId: 'c9', resultPreview: 'stale' },
  ];

  const messages = rebuildMessagesFromAudit(records);
  assert.equal(messages.length, 4);

  const callPart = (messages[0].content as Array<Record<string, unknown>>)[0];
  assert.equal(messages[0].role, 'assistant');
  assert.equal(callPart.type, 'tool-call');
  assert.equal(callPart.toolCallId, 'c1');
  assert.deepEqual(callPart.input, { command: 'uptime' });

  const resultPart = (messages[1].content as Array<Record<string, unknown>>)[0];
  assert.equal(messages[1].role, 'tool');
  assert.equal(resultPart.type, 'tool-result');
  assert.deepEqual(resultPart.output, { type: 'text', value: 'up 3 days' });

  // c2 never got a recorded result — the placeholder keeps pairing intact.
  const missing = (messages[3].content as Array<Record<string, unknown>>)[0];
  assert.deepEqual(missing.output, { type: 'text', value: '(no result recorded)' });
});
