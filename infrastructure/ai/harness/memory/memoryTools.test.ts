import test from 'node:test';
import assert from 'node:assert/strict';

import {
  MEMORY_KINDS,
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_UPDATE_TOOL_NAME,
  SKILL_PROPOSE_TOOL_NAME,
  createMemoryProposeTool,
  createMemoryRecallTool,
  createMemoryUpdateTool,
  createSkillProposeTool,
  formatRecallHits,
  formatWriteResult,
  memoryProposeDeclaration,
  memoryRecallDeclaration,
  memoryUpdateDeclaration,
  resolveMemoryScope,
  resolveTurnEnvironment,
  skillProposeDeclaration,
  type MemoryPersistence,
  type MemoryTurnHost,
} from './memoryTools';

type ExecuteFn = (input: unknown, options: { toolCallId: string }) => Promise<string>;

const WEB: MemoryTurnHost = {
  sessionId: 'term-1',
  hostId: 'h_web',
  hostname: 'web01',
  label: 'Web One',
  remoteIp: '10.0.0.21',
  remoteIpSource: 'ssh-connection',
};
const DB: MemoryTurnHost = {
  sessionId: 'term-2',
  hostId: 'h_db',
  hostname: 'db01',
  remoteIp: '10.0.0.22',
  remoteIpSource: 'ssh-connection',
};
/** The same two machines, filed under the top-level group `prod`. */
const PROD_WEB: MemoryTurnHost = { ...WEB, environment: 'prod' };
const PROD_DB: MemoryTurnHost = { ...DB, environment: 'prod' };
const STAGING_WEB: MemoryTurnHost = { ...WEB, hostId: 'h_stage', environment: 'staging' };

const WEB_SCOPE: HuntianMemoryScope = {
  scopeKey: 'ip4_10_0_0_21',
  kind: 'ip4',
  canonical: '10.0.0.21',
  serverIp: '10.0.0.21',
  hostname: 'web01',
  source: 'ssh-connection',
  resolvedAt: 1234,
};

interface FakeOverrides {
  proposeResult?: HuntianMemoryWriteResult | undefined;
  updateResult?: HuntianMemoryWriteResult | undefined;
  recallResult?: { entries: HuntianMemoryRecallHit[]; reason?: string };
  scopeResult?: HuntianMemoryScope | undefined;
  skillResult?: { accepted: boolean; slug?: string; reason?: string; message?: string } | undefined;
}

function fakePersistence(overrides: FakeOverrides = {}) {
  const calls: {
    propose: unknown[];
    update: unknown[];
    recall: unknown[];
    resolveScope: unknown[];
    proposeSkill: unknown[];
  } = { propose: [], update: [], recall: [], resolveScope: [], proposeSkill: [] };
  // `in` (not !== undefined): an override may legitimately BE undefined,
  // modelling an unavailable store on that one method.
  const has = (key: keyof FakeOverrides) => key in overrides;
  const persistence: MemoryPersistence = {
    propose: async (input) => {
      calls.propose.push(input);
      return has('proposeResult')
        ? overrides.proposeResult
        : { accepted: true, id: 'mem_1', target: String((input as { target?: string }).target ?? '') };
    },
    update: async (input) => {
      calls.update.push(input);
      return has('updateResult')
        ? overrides.updateResult
        : { accepted: true, id: (input as { id: string }).id, target: 'user' };
    },
    recall: async (query) => {
      calls.recall.push(query);
      return overrides.recallResult ?? { entries: [] };
    },
    resolveScope: async (hint) => {
      calls.resolveScope.push(hint);
      return has('scopeResult') ? overrides.scopeResult : WEB_SCOPE;
    },
    proposeSkill: async (proposal) => {
      calls.proposeSkill.push(proposal);
      return has('skillResult')
        ? overrides.skillResult
        : { accepted: true, slug: (proposal as { slug: string }).slug };
    },
  };
  return { persistence, calls };
}

function recallHit(partial: Partial<HuntianMemoryRecallHit>): HuntianMemoryRecallHit {
  return {
    id: 'mem_1',
    kind: 'fact',
    description: 'web01 runs nginx 1.24',
    confidence: 0.8,
    pinned: false,
    rev: 1,
    supersedes: null,
    tags: { hostIds: [], hostnames: [], capabilityIds: [] },
    source: { agentId: 'huntian', at: 1 },
    hits: 0,
    lastHitAt: null,
    expiresAt: null,
    body: 'nginx/1.24 from the distro package.',
    target: 'ip4_10_0_0_21',
    match: 'ip',
    score: 3.5,
    superseded: false,
    ...partial,
  };
}

// --- resolveMemoryScope -----------------------------------------------------

test('resolveMemoryScope treats "user" case-insensitively, even with no hosts', () => {
  assert.deepEqual(resolveMemoryScope('user', []), { kind: 'user' });
  assert.deepEqual(resolveMemoryScope(' USER ', [WEB]), { kind: 'user' });
});

test('resolveMemoryScope defaults to the only active host', () => {
  const resolution = resolveMemoryScope(undefined, [WEB]);
  assert.deepEqual(resolution, { kind: 'host', host: WEB });
  assert.deepEqual(resolveMemoryScope('   ', [WEB]), { kind: 'host', host: WEB });
});

test('resolveMemoryScope refuses to guess among several hosts', () => {
  const resolution = resolveMemoryScope(undefined, [WEB, DB]);
  assert.equal(resolution.kind, 'reject');
  if (resolution.kind === 'reject') {
    assert.equal(resolution.reason, 'ambiguous_scope');
    assert.match(resolution.message, /explicit scope/i);
  }
});

test('resolveMemoryScope refuses when no host is bound', () => {
  const resolution = resolveMemoryScope(undefined, []);
  assert.equal(resolution.kind, 'reject');
  if (resolution.kind === 'reject') assert.equal(resolution.reason, 'no_scope_bound');
});

test('resolveMemoryScope ignores hosts without an identity', () => {
  const anonymous: MemoryTurnHost = { remoteIp: '10.0.0.99', label: 'Anon' };
  const resolution = resolveMemoryScope(undefined, [anonymous]);
  assert.equal(resolution.kind, 'reject');
  if (resolution.kind === 'reject') assert.equal(resolution.reason, 'no_scope_bound');
});

test('resolveMemoryScope matches a named host by every identity field', () => {
  for (const needle of ['web01', 'WEB01', 'h_web', 'web one', 'term-1', '10.0.0.21']) {
    const resolution = resolveMemoryScope(needle, [WEB, DB]);
    assert.equal(resolution.kind, 'host', needle);
    if (resolution.kind === 'host') assert.equal(resolution.host.hostname, 'web01');
  }
});

test('resolveMemoryScope rejects a name that is not in the turn', () => {
  const resolution = resolveMemoryScope('cache01', [WEB, DB]);
  assert.equal(resolution.kind, 'reject');
  if (resolution.kind === 'reject') {
    assert.equal(resolution.reason, 'scope_not_in_turn');
    assert.match(resolution.message, /does not match any host active in this turn/i);
  }
});

test('resolveMemoryScope resolves "environment" to the one the turn shares', () => {
  assert.deepEqual(resolveMemoryScope('environment', [PROD_WEB]), { kind: 'environment', environment: 'prod' });
  assert.deepEqual(resolveMemoryScope(' ENVIRONMENT ', [PROD_WEB, PROD_DB]), { kind: 'environment', environment: 'prod' });
});

test('resolveMemoryScope refuses "environment" when the turn has none', () => {
  // Several environments: the store never guesses which one a write belongs to.
  const across = resolveMemoryScope('environment', [PROD_WEB, STAGING_WEB]);
  assert.equal(across.kind, 'reject');
  if (across.kind !== 'reject') return;
  assert.equal(across.reason, 'no_environment');

  const none = resolveMemoryScope('environment', []);
  assert.equal(none.kind, 'reject');
  if (none.kind !== 'reject') return;
  assert.equal(none.reason, 'no_environment');
});

test('resolveTurnEnvironment is the one environment the turn shares', () => {
  assert.equal(resolveTurnEnvironment([PROD_WEB]), 'prod');
  assert.equal(resolveTurnEnvironment([PROD_WEB, PROD_DB]), 'prod');
  assert.equal(resolveTurnEnvironment([PROD_WEB, STAGING_WEB]), undefined);
  assert.equal(resolveTurnEnvironment([WEB]), undefined, 'a host that names no environment');
  assert.equal(resolveTurnEnvironment([]), undefined);
});

// --- formatWriteResult / formatRecallHits -----------------------------------

test('formatWriteResult covers unavailable, accepted, deduped and every refusal', () => {
  assert.match(formatWriteResult(undefined, 'proposal'), /store is unavailable/i);
  assert.match(
    formatWriteResult({ accepted: true, id: 'mem_9', target: 'user' }, 'proposal'),
    /accepted \(id mem_9, partition user\)/i,
  );
  assert.match(
    formatWriteResult({ accepted: true, id: 'mem_9', target: 'user', deduped: true }, 'proposal'),
    /identical entry from the last 24h/i,
  );
  const full = formatWriteResult(
    { accepted: false, reason: 'index_full', message: 'Consolidate existing entries first.' },
    'proposal',
  );
  assert.match(full, /refused — index_full\. Consolidate existing entries first\./u);
  assert.match(
    formatWriteResult({ accepted: false, reason: 'secret_detected', message: 'x' }, 'proposal'),
    /secret-like token/i,
  );
  assert.match(
    formatWriteResult({ accepted: false, reason: 'invalid_fields', message: 'body too long' }, 'update'),
    /Memory update refused \(invalid_fields\): body too long/,
  );
});

test('formatRecallHits renders id, kind, target, match, score, flags and an indented body', () => {
  assert.equal(formatRecallHits([]), 'No memory entries matched.');
  assert.equal(formatRecallHits([], 'unknown_entry'), 'No entry with that id.');

  const text = formatRecallHits([
    recallHit({}),
    recallHit({
      id: 'mem_2',
      kind: 'procedure',
      score: null,
      match: 'user',
      pinned: true,
      superseded: true,
      target: 'user',
      confidence: 1,
      rev: 3,
      body: 'line one\nline two',
      description: 'rotate logs monthly',
    }),
  ]);
  assert.match(text, /- mem_1 \[fact\] \(ip4_10_0_0_21, match ip score 3\.50\) conf 0\.8 rev 1: web01 runs nginx 1\.24/);
  assert.match(text, /nginx\/1\.24 from the distro package\./);
  assert.match(text, /- mem_2 \[procedure\] \(user, match user, pinned, superseded\) conf 1 rev 3: rotate logs monthly/);
  assert.match(text, /line one\n {2}line two/);
});

// --- memory_propose ----------------------------------------------------------

test('memory_propose with scope "user" skips scope resolution entirely', async () => {
  const { persistence, calls } = fakePersistence();
  const propose = createMemoryProposeTool({
    chatSessionId: 'chat-1',
    turnId: 'turn-9',
    getTurnHosts: () => [WEB, DB],
    persistence,
  });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { scope: 'user', kind: 'preference', description: 'prefers UTC logs', body: 'Always show timestamps in UTC.' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /accepted \(id mem_1, partition user\)/);
  assert.equal(calls.resolveScope.length, 0);
  assert.deepEqual(calls.propose[0], {
    kind: 'preference',
    description: 'prefers UTC logs',
    body: 'Always show timestamps in UTC.',
    source: { agentId: 'huntian', chatSessionId: 'chat-1', turnId: 'turn-9' },
    target: 'user',
  });
});

test('memory_propose resolves the single turn host into its partition', async () => {
  const { persistence, calls } = fakePersistence();
  const propose = createMemoryProposeTool({
    chatSessionId: 'chat-1',
    getTurnHosts: () => [WEB],
    persistence,
  });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { kind: 'fact', description: 'nginx 1.24', body: 'nginx/1.24 from the distro package.', confidence: 0.9, pinned: true },
    { toolCallId: 'c1' },
  );
  assert.match(result, /accepted \(id mem_1, partition ip4_10_0_0_21\)/);
  assert.deepEqual(calls.resolveScope[0], {
    serverIp: '10.0.0.21',
    hostId: 'h_web',
    hostname: 'web01',
    source: 'ssh-connection',
  });
  const input = calls.propose[0] as { target: string; scope: HuntianMemoryScope; hostId: string; hostLabel: string; source: { agentId: string; turnId?: string } };
  assert.equal(input.target, 'ip4_10_0_0_21');
  assert.deepEqual(input.scope, WEB_SCOPE);
  assert.equal(input.hostId, 'h_web');
  assert.equal(input.hostLabel, 'Web One');
  assert.equal(input.source.turnId, undefined);
});

test('memory_propose refuses an ambiguous scope before touching the store', async () => {
  const { persistence, calls } = fakePersistence();
  const propose = createMemoryProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB, DB], persistence });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { kind: 'fact', description: 'd', body: 'b' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /refused — ambiguous_scope/i);
  assert.match(result, /never picks a host for you/i);
  assert.equal(calls.propose.length, 0);
  assert.equal(calls.resolveScope.length, 0);
});

test('memory_propose reports a failed scope resolution and an unavailable store', async () => {
  const resolved = fakePersistence({ scopeResult: undefined });
  const propose = createMemoryProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB], persistence: resolved.persistence });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { kind: 'fact', description: 'd', body: 'b' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /scope could not be resolved/i);
  assert.equal(resolved.calls.propose.length, 0);

  const unavailable = fakePersistence({ proposeResult: undefined });
  const propose2 = createMemoryProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB], persistence: unavailable.persistence });
  const result2 = await (propose2.execute as unknown as ExecuteFn)(
    { kind: 'fact', description: 'd', body: 'b' },
    { toolCallId: 'c1' },
  );
  assert.match(result2, /store is unavailable/i);
});

test('memory_propose passes an index_full refusal through verbatim', async () => {
  const { persistence } = fakePersistence({
    proposeResult: { accepted: false, reason: 'index_full', message: 'The index is full; consolidate with memory_update supersedes.' },
  });
  const propose = createMemoryProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB], persistence });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { kind: 'fact', description: 'd', body: 'b' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /refused — index_full\. The index is full; consolidate with memory_update supersedes\./u);
});

test('memory_propose with scope "environment" writes to the environment layer', async () => {
  const { persistence, calls } = fakePersistence();
  const propose = createMemoryProposeTool({
    chatSessionId: 'chat-1',
    getTurnHosts: () => [PROD_WEB, PROD_DB],
    persistence,
  });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { scope: 'environment', kind: 'fact', description: 'deploy window', body: 'deploys run on tuesday' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /accepted \(id mem_1, partition environment\)/);
  assert.equal(calls.resolveScope.length, 0, 'the environment layer names no machine');
  assert.deepEqual(calls.propose[0], {
    kind: 'fact',
    description: 'deploy window',
    body: 'deploys run on tuesday',
    source: { agentId: 'huntian', chatSessionId: 'chat-1' },
    target: 'environment',
    environment: 'prod',
  });
});

test('memory_propose refuses "environment" when the turn spans two of them', async () => {
  const { persistence, calls } = fakePersistence();
  const propose = createMemoryProposeTool({
    chatSessionId: 'chat-1',
    getTurnHosts: () => [PROD_WEB, STAGING_WEB],
    persistence,
  });
  const result = await (propose.execute as unknown as ExecuteFn)(
    { scope: 'environment', kind: 'fact', description: 'd', body: 'b' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /refused — no_environment/i);
  assert.equal(calls.propose.length, 0);
});

test('memory_propose carries the host environment into the scope and the write', async () => {
  const { persistence, calls } = fakePersistence();
  const propose = createMemoryProposeTool({
    chatSessionId: 'chat-1',
    getTurnHosts: () => [PROD_WEB],
    persistence,
  });
  await (propose.execute as unknown as ExecuteFn)(
    { kind: 'fact', description: 'nginx 1.24', body: 'nginx/1.24 from the distro package.' },
    { toolCallId: 'c1' },
  );
  assert.deepEqual(calls.resolveScope[0], {
    serverIp: '10.0.0.21',
    hostId: 'h_web',
    hostname: 'web01',
    source: 'ssh-connection',
    environment: 'prod',
  });
  const input = calls.propose[0] as { target: string; environment: string };
  assert.equal(input.environment, 'prod');
});

// --- memory_update -----------------------------------------------------------

test('memory_update passes every provided field through with actor agent', async () => {
  const { persistence, calls } = fakePersistence();
  const update = createMemoryUpdateTool({ chatSessionId: 'chat-1', getTurnHosts: () => [] , persistence });
  const result = await (update.execute as unknown as ExecuteFn)(
    { id: 'mem_5', body: 'corrected', confidence: 0.4, supersedes: 'mem_1', pinned: false },
    { toolCallId: 'c1' },
  );
  assert.match(result, /Memory update accepted \(id mem_5/u);
  assert.deepEqual(calls.update[0], {
    id: 'mem_5',
    body: 'corrected',
    confidence: 0.4,
    pinned: false,
    supersedes: 'mem_1',
    actor: 'agent',
  });
});

test('memory_update is bounded by the turn environment', async () => {
  // An entry of another environment is not this turn's to correct: the store
  // refuses it, and the refusal is passed through.
  const { persistence, calls } = fakePersistence({
    updateResult: { accepted: false, reason: 'invalid_scope', message: 'this entry belongs to another environment' },
  });
  const update = createMemoryUpdateTool({ chatSessionId: 'chat-1', getTurnHosts: () => [PROD_WEB], persistence });
  const result = await (update.execute as unknown as ExecuteFn)(
    { id: 'mem_5', body: 'corrected' },
    { toolCallId: 'c1' },
  );
  assert.match(result, /refused \(invalid_scope\): this entry belongs to another environment/u);
  assert.equal((calls.update[0] as { environment?: string }).environment, 'prod');
});

// --- memory_recall -----------------------------------------------------------

test('memory_recall without a scope uses the single turn host as hints', async () => {
  const { persistence, calls } = fakePersistence();
  const recall = createMemoryRecallTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB], persistence });
  await (recall.execute as unknown as ExecuteFn)({ query: 'nginx' }, { toolCallId: 'c1' });
  assert.deepEqual(calls.recall[0], {
    query: 'nginx',
    serverIp: '10.0.0.21',
    hostname: 'web01',
    hostId: 'h_web',
  });
});

test('memory_recall with scope "user" or with an id drops the host hints', async () => {
  const { persistence, calls } = fakePersistence();
  const recall = createMemoryRecallTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB], persistence });
  await (recall.execute as unknown as ExecuteFn)({ query: 'preferences', scope: 'user' }, { toolCallId: 'c1' });
  assert.deepEqual(calls.recall[0], { query: 'preferences' });
  await (recall.execute as unknown as ExecuteFn)({ id: 'mem_1' }, { toolCallId: 'c2' });
  assert.deepEqual(calls.recall[1], { id: 'mem_1' });
});

test('memory_recall biases toward a named host and ignores an unknown one', async () => {
  const { persistence, calls } = fakePersistence();
  const recall = createMemoryRecallTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB, DB], persistence });
  await (recall.execute as unknown as ExecuteFn)({ query: 'slow queries', scope: 'db01', topN: 3 }, { toolCallId: 'c1' });
  assert.deepEqual(calls.recall[0], {
    query: 'slow queries',
    serverIp: '10.0.0.22',
    hostname: 'db01',
    hostId: 'h_db',
    topN: 3,
  });
  await (recall.execute as unknown as ExecuteFn)({ query: 'anything', scope: 'cache01' }, { toolCallId: 'c2' });
  assert.deepEqual(calls.recall[1], { query: 'anything' });
});

test('memory_recall without hints on a multi-host turn still searches', async () => {
  const { persistence, calls } = fakePersistence();
  const recall = createMemoryRecallTool({ chatSessionId: 'chat-1', getTurnHosts: () => [WEB, DB], persistence });
  const result = await (recall.execute as unknown as ExecuteFn)({ query: 'nginx' }, { toolCallId: 'c1' });
  assert.deepEqual(calls.recall[0], { query: 'nginx' });
  assert.equal(result, 'No memory entries matched.');
});

test('memory_recall bounds the search by the turn environment', async () => {
  const { persistence, calls } = fakePersistence();
  const recall = createMemoryRecallTool({ chatSessionId: 'chat-1', getTurnHosts: () => [PROD_WEB], persistence });
  await (recall.execute as unknown as ExecuteFn)({ query: 'nginx' }, { toolCallId: 'c1' });
  assert.deepEqual(calls.recall[0], {
    query: 'nginx',
    serverIp: '10.0.0.21',
    hostname: 'web01',
    hostId: 'h_web',
    environment: 'prod',
  });

  // The environment layer is asked for without any host hint.
  await (recall.execute as unknown as ExecuteFn)({ query: 'deploys', scope: 'environment' }, { toolCallId: 'c2' });
  assert.deepEqual(calls.recall[1], { query: 'deploys', environment: 'prod' });
});

// --- skill_propose -----------------------------------------------------------

test('skill_propose stages the proposal and stresses that it never executes', async () => {
  const { persistence, calls } = fakePersistence();
  const proposeSkill = createSkillProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [], persistence });
  const result = await (proposeSkill.execute as unknown as ExecuteFn)(
    { slug: 'rotate-app-logs', content: '# Rotate\n\nsteps', name: 'Rotate app logs', description: 'How to rotate.' },
    { toolCallId: 'c1' },
  );
  assert.deepEqual(calls.proposeSkill[0], {
    slug: 'rotate-app-logs',
    content: '# Rotate\n\nsteps',
    name: 'Rotate app logs',
    description: 'How to rotate.',
  });
  assert.match(result, /staged at _proposed\/rotate-app-logs\/SKILL\.md/);
  assert.match(result, /does not execute and does not inject/i);
});

test('skill_propose reports refusals and an unavailable store', async () => {
  const secret = fakePersistence({ skillResult: { accepted: false, reason: 'secret_detected' } });
  const proposeSkill = createSkillProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [], persistence: secret.persistence });
  const result = await (proposeSkill.execute as unknown as ExecuteFn)({ slug: 's', content: 'c' }, { toolCallId: 'c1' });
  assert.match(result, /secret-like token/i);

  const refused = fakePersistence({ skillResult: { accepted: false, reason: 'invalid_slug', message: 'bad slug' } });
  const proposeSkill2 = createSkillProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [], persistence: refused.persistence });
  const result2 = await (proposeSkill2.execute as unknown as ExecuteFn)({ slug: 's', content: 'c' }, { toolCallId: 'c2' });
  assert.match(result2, /refused \(invalid_slug\): bad slug/);

  const gone = fakePersistence({ skillResult: undefined });
  const proposeSkill3 = createSkillProposeTool({ chatSessionId: 'chat-1', getTurnHosts: () => [], persistence: gone.persistence });
  const result3 = await (proposeSkill3.execute as unknown as ExecuteFn)({ slug: 's', content: 'c' }, { toolCallId: 'c3' });
  assert.match(result3, /skills store is unavailable/i);
});

// --- declarations -------------------------------------------------------------

test('the declarations carry the tool names and closed schemas', () => {
  const propose = memoryProposeDeclaration();
  assert.equal(propose.type, 'function');
  assert.equal(propose.name, MEMORY_PROPOSE_TOOL_NAME);
  assert.deepEqual(propose.inputSchema.required, ['kind', 'description', 'body']);
  assert.equal(propose.inputSchema.additionalProperties, false);

  const update = memoryUpdateDeclaration();
  assert.equal(update.name, MEMORY_UPDATE_TOOL_NAME);
  assert.deepEqual(update.inputSchema.required, ['id']);

  const recall = memoryRecallDeclaration();
  assert.equal(recall.name, MEMORY_RECALL_TOOL_NAME);
  assert.equal(recall.inputSchema.required, undefined);

  const skill = skillProposeDeclaration();
  assert.equal(skill.name, SKILL_PROPOSE_TOOL_NAME);
  assert.deepEqual(skill.inputSchema.required, ['slug', 'content']);

  assert.deepEqual([...MEMORY_KINDS], ['fact', 'procedure', 'preference', 'feedback']);
});
