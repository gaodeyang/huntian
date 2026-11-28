import test from 'node:test';
import assert from 'node:assert/strict';

import {
  createPermissionMiddleware,
  type PermissionDecisionEvent,
} from '../middleware/permissionMiddleware';
import type { ActingContext, ActingOutcome } from '../middleware/types';
import {
  setActivePermissionGrants,
  type PermissionGrantRule,
} from '../permissionGrants';
import type { AgentBackend } from '../types';
import {
  BUILTIN_DENY_RULES,
  InMemoryPlanGrantStore,
  PermissionEngine,
  ruleMatches,
  toPermissionMode,
  type PermissionCallContext,
} from './permissionEngine';

// --- helpers ---------------------------------------------------------------

function call(overrides: Partial<PermissionCallContext> = {}): PermissionCallContext {
  return { toolName: 'demo_tool', capabilityId: 'demo.tool', args: {}, ...overrides };
}

function terminalCall(
  command: string,
  overrides: Partial<PermissionCallContext> = {},
): PermissionCallContext {
  return call({
    toolName: 'terminal_execute',
    capabilityId: 'terminal.execute',
    args: { command, sessionId: 'sess-1' },
    ...overrides,
  });
}

const sentinel: ActingOutcome = {
  output: { type: 'text', value: 'executed' },
  isError: false,
  preview: 'executed',
};

function actingContext(
  overrides: Partial<ActingContext> = {},
  callOverrides: Partial<ActingContext['call']> = {},
): ActingContext {
  return {
    call: {
      toolCallId: 'call-1',
      toolName: 'terminal_execute',
      args: { command: 'systemctl restart nginx', sessionId: 'sess-1' },
      capabilityId: 'terminal.execute',
      ...callOverrides,
    },
    stepNumber: 1,
    stepMessages: [],
    chatSessionId: 'chat-1',
    turnId: 'turn-1',
    abortSignal: new AbortController().signal,
    permissionMode: 'confirm',
    ...overrides,
  };
}

interface RecordedApproval {
  toolCallId: string;
  toolName: string;
  args: Record<string, unknown>;
  chatSessionId?: string;
  timeoutMs?: number;
  capabilityId?: string;
  backend?: AgentBackend;
  opts?: { skipGrantCheck?: boolean };
}

function recordingApproval(approved: boolean): {
  fn: typeof import('../../shared/approvalGate').requestApproval;
  calls: RecordedApproval[];
} {
  const calls: RecordedApproval[] = [];
  const fn = async (
    toolCallId: string,
    toolName: string,
    args: Record<string, unknown>,
    chatSessionId?: string,
    timeoutMs?: number,
    capabilityId?: string,
    backend?: AgentBackend,
    opts?: { skipGrantCheck?: boolean },
  ): Promise<boolean> => {
    calls.push({ toolCallId, toolName, args, chatSessionId, timeoutMs, capabilityId, backend, opts });
    return approved;
  };
  return { fn, calls };
}

function grantFixture(capabilityId = 'terminal.execute'): PermissionGrantRule {
  return { id: 'g-fixture', capabilityId, sessionPattern: '*', createdAt: Date.now() };
}

// --- mode mapping ----------------------------------------------------------

test('toPermissionMode maps legacy and unified modes into one enum', () => {
  assert.equal(toPermissionMode('observer'), 'observer');
  assert.equal(toPermissionMode('confirm'), 'confirm');
  assert.equal(toPermissionMode('accept-edits'), 'accept-edits');
  assert.equal(toPermissionMode('bypass'), 'bypass');
  assert.equal(toPermissionMode('auto'), 'bypass');
  assert.equal(toPermissionMode('nonsense' as never), 'confirm');
});

// --- stage 1: self-check (bypass-immune) ------------------------------------

test('self-check denies destructive commands even under bypass with no rules', () => {
  const engine = new PermissionEngine({ rules: [] });
  const cases: Array<[command: string, expected: string]> = [
    ['rm -rf /', 'filesystem root'],
    ['sudo rm -rf / --no-preserve-root', 'filesystem root'],
    ['mkfs.ext4 /dev/sdb1', 'format'],
    ['dd if=/dev/zero of=/dev/sda', 'block device'],
    [':(){ :|:& };:', 'fork bomb'],
  ];
  for (const [command, expected] of cases) {
    const decision = engine.evaluate(terminalCall(command), 'bypass');
    assert.equal(decision.behavior, 'deny', command);
    assert.equal(decision.source, 'self-check', command);
    assert.match(decision.reason, new RegExp(expected), command);
  }
});

test('self-check passes benign commands through to the mode default', () => {
  const engine = new PermissionEngine({ rules: [] });
  const decision = engine.evaluate(terminalCall('ls -la /var/log'), 'bypass');
  assert.equal(decision.behavior, 'allow');
  assert.equal(decision.source, 'mode');
});

test('sftp.delete self-check protects system paths', () => {
  const engine = new PermissionEngine({ rules: [] });
  const sftpCall = (path: string) => call({
    toolName: 'sftp_delete',
    capabilityId: 'sftp.delete',
    args: { path },
  });

  const etc = engine.evaluate(sftpCall('/etc/'), 'bypass');
  assert.equal(etc.behavior, 'deny');
  assert.equal(etc.source, 'self-check');
  assert.match(etc.reason, /\/etc/);

  assert.equal(engine.evaluate(sftpCall('/'), 'bypass').behavior, 'deny');
  assert.equal(engine.evaluate(sftpCall('/home/deploy/app'), 'bypass').behavior, 'allow');
});

test('external tools without a declared self-check get the conservative default', () => {
  const writeCall = call({
    toolName: 'plugin_deploy',
    capabilityId: 'plugin.deploy',
    external: true,
    policy: { write: true },
  });

  const engine = new PermissionEngine({ rules: [] });
  const decision = engine.evaluate(writeCall, 'bypass');
  assert.equal(decision.behavior, 'ask');
  assert.equal(decision.source, 'self-check');
  assert.match(decision.reason, /External tool/);

  // Not even an ALLOW rule may downgrade a self-check ASK.
  const allowEngine = new PermissionEngine({
    rules: [{ id: 'allow-plugin', behavior: 'allow', capabilityId: 'plugin.deploy' }],
  });
  assert.equal(allowEngine.evaluate(writeCall, 'bypass').behavior, 'ask');

  // External reads are unaffected.
  const read = engine.evaluate(call({ toolName: 'plugin_status', capabilityId: 'plugin.status', external: true }), 'bypass');
  assert.equal(read.behavior, 'allow');

  // An explicit 'none' opts a tool out.
  const optedOut = new PermissionEngine({ rules: [], selfChecks: { 'plugin.deploy': 'none' } });
  assert.equal(optedOut.evaluate(writeCall, 'bypass').behavior, 'allow');
});

// --- stage 2: DENY rules ----------------------------------------------------

test('a DENY rule beats an ALLOW rule regardless of priority, even under bypass', () => {
  const engine = new PermissionEngine({
    rules: [
      { id: 'allow-exec', behavior: 'allow', capabilityId: 'terminal.execute', priority: 100 },
      {
        id: 'deny-exec',
        behavior: 'deny',
        capabilityId: 'terminal.execute',
        priority: 0,
        reason: 'Policy forbids remote execution here.',
      },
    ],
  });
  const decision = engine.evaluate(terminalCall('systemctl restart nginx'), 'bypass');
  assert.equal(decision.behavior, 'deny');
  assert.equal(decision.ruleId, 'deny-exec');
  assert.equal(decision.source, 'rule');
  assert.equal(decision.reason, 'Policy forbids remote execution here.');
});

test('the shipped builtin DENY set blocks the destructive quartet', () => {
  // A tool without a registered self-check exercises the rule layer directly.
  const engine = new PermissionEngine();
  assert.deepEqual(
    BUILTIN_DENY_RULES.map(rule => rule.id),
    ['builtin-destructive-fs', 'builtin-mkfs', 'builtin-dd-device', 'builtin-fork-bomb'],
  );
  const shell = (command: string) => call({
    toolName: 'custom_shell',
    capabilityId: 'custom.shell',
    args: { command },
  });

  assert.equal(engine.evaluate(shell('rm -rf /'), 'bypass').ruleId, 'builtin-destructive-fs');
  assert.equal(engine.evaluate(shell('rm -rf / --no-preserve-root'), 'bypass').ruleId, 'builtin-destructive-fs');
  assert.equal(engine.evaluate(shell('mkfs.ext4 /dev/sdb1'), 'bypass').ruleId, 'builtin-mkfs');
  assert.equal(engine.evaluate(shell('dd if=/dev/zero of=/dev/sda'), 'bypass').ruleId, 'builtin-dd-device');
  assert.equal(engine.evaluate(shell(':(){ :|:& };:'), 'bypass').ruleId, 'builtin-fork-bomb');
  assert.equal(engine.evaluate(shell('cat /var/log/syslog'), 'bypass').behavior, 'allow');

  // A sudo prefix defeats the glob rules, but the self-check layer still
  // catches it on terminal.execute — the two layers are complementary.
  const sudo = engine.evaluate(terminalCall('sudo mkfs.ext4 /dev/sdb1'), 'bypass');
  assert.equal(sudo.behavior, 'deny');
  assert.equal(sudo.source, 'self-check');
});

// --- commandPattern segment semantics ---------------------------------------

test('deny commandPattern matches any segment; allow requires every segment', () => {
  const denyEngine = new PermissionEngine({
    rules: [{ id: 'deny-stop', behavior: 'deny', commandPattern: 'systemctl stop *' }],
  });
  const denied = denyEngine.evaluate(terminalCall('echo hi && systemctl stop nginx'), 'bypass');
  assert.equal(denied.behavior, 'deny');
  assert.equal(denied.ruleId, 'deny-stop');

  const allowEngine = new PermissionEngine({
    rules: [{ id: 'allow-stop', behavior: 'allow', commandPattern: 'systemctl stop *' }],
  });
  // The allow does not cover the compound command -> falls to the mode default.
  const compound = allowEngine.evaluate(
    terminalCall('echo hi && systemctl stop nginx', { policy: { write: true } }),
    'confirm',
  );
  assert.equal(compound.behavior, 'ask');
  assert.equal(compound.source, 'mode');

  // A single-segment command fully covered by the pattern is allowed.
  const single = allowEngine.evaluate(
    terminalCall('systemctl stop nginx', { policy: { write: true } }),
    'confirm',
  );
  assert.equal(single.behavior, 'allow');
  assert.equal(single.ruleId, 'allow-stop');
});

// --- rule matching primitives ------------------------------------------------

test('ruleMatches: target, chatSessionId, args, and wildcard semantics', () => {
  const base: PermissionCallContext = { toolName: 't', capabilityId: 'terminal.execute', args: {} };

  assert.ok(ruleMatches({ id: 'r', behavior: 'deny', target: 'host:h1' }, { ...base, hostId: 'h1' }));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'deny', target: 'host:h1' }, { ...base, hostId: 'h2' }));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'deny', target: 'host:h1' }, base));
  assert.ok(ruleMatches({ id: 'r', behavior: 'deny', target: '10.0.0.*' }, { ...base, remoteIp: '10.0.0.5' }));
  assert.ok(ruleMatches({ id: 'r', behavior: 'deny', target: '*.prod' }, { ...base, hostname: 'web.prod' }));

  assert.ok(ruleMatches({ id: 'r', behavior: 'deny', chatSessionId: 'c1' }, { ...base, chatSessionId: 'c1' }));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'deny', chatSessionId: 'c1' }, { ...base, chatSessionId: 'c2' }));

  assert.ok(ruleMatches({ id: 'r', behavior: 'deny', capabilityId: '*' }, base));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'deny', capabilityId: 'sftp.delete' }, base));

  // Note: patterns starting with '/' are parsed as regex literals by the
  // shared patternMatches primitive (same semantics as the grant store), so
  // path globs avoid a leading slash or use the explicit /regex/ form.
  assert.ok(ruleMatches({ id: 'r', behavior: 'ask', args: { path: 'etc/*' } }, { ...base, args: { path: 'etc/passwd' } }));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'ask', args: { path: 'etc/*' } }, { ...base, args: { path: 'tmp/x' } }));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'ask', args: { path: 'etc/*' } }, { ...base, args: {} }));
  assert.ok(ruleMatches({ id: 'r', behavior: 'ask', args: { path: '/^\\/etc\\//' } }, { ...base, args: { path: '/etc/passwd' } }));
  assert.ok(ruleMatches({ id: 'r', behavior: 'ask', args: { port: 22 } }, { ...base, args: { port: 22 } }));
  assert.ok(!ruleMatches({ id: 'r', behavior: 'ask', args: { port: 22 } }, { ...base, args: { port: 2222 } }));

  // A command-scoped rule never matches a call without a command.
  assert.ok(!ruleMatches({ id: 'r', behavior: 'deny', commandPattern: 'ls*' }, base));
});

// --- priority / specificity / deny-biased ties --------------------------------

test('within a stage, higher priority wins; ties break by specificity', () => {
  const priorityEngine = new PermissionEngine({
    rules: [
      { id: 'ask-low', behavior: 'ask', capabilityId: 'terminal.execute', priority: 5 },
      { id: 'ask-high', behavior: 'ask', capabilityId: 'terminal.execute', priority: 10 },
    ],
  });
  assert.equal(priorityEngine.evaluate(terminalCall('ls'), 'confirm').ruleId, 'ask-high');

  const specificityEngine = new PermissionEngine({
    rules: [
      { id: 'ask-broad', behavior: 'ask', capabilityId: 'terminal.execute' },
      { id: 'ask-narrow', behavior: 'ask', capabilityId: 'terminal.execute', target: 'host:h1' },
    ],
  });
  assert.equal(specificityEngine.evaluate(terminalCall('ls', { hostId: 'h1' }), 'confirm').ruleId, 'ask-narrow');
});

test('exact cross-behavior ties resolve deny-biased (ASK stage precedes ALLOW)', () => {
  const engine = new PermissionEngine({
    rules: [
      { id: 'allow-tie', behavior: 'allow', capabilityId: 'terminal.execute', priority: 3 },
      { id: 'ask-tie', behavior: 'ask', capabilityId: 'terminal.execute', priority: 3 },
    ],
  });
  const decision = engine.evaluate(terminalCall('ls'), 'bypass');
  assert.equal(decision.behavior, 'ask');
  assert.equal(decision.ruleId, 'ask-tie');
});

// --- stage 4: one-shot plan grants ---------------------------------------------

test('a preview reports the decision without spending the plan grant', () => {
  const store = new InMemoryPlanGrantStore();
  const engine = new PermissionEngine({ rules: [], planGrants: store });
  const grantKey = { planId: 'p1', stepId: 's2', invocationHash: 'h-abc' };
  store.add(grantKey);
  const write = call({ policy: { write: true } });

  const previewed = engine.preview({ ...write, plan: grantKey }, 'confirm');
  assert.equal(previewed.behavior, 'allow');
  assert.equal(previewed.source, 'plan-grant');
  assert.equal(store.size, 1, 'the preview did not spend the grant');

  const spent = engine.evaluate({ ...write, plan: grantKey }, 'confirm');
  assert.equal(spent.behavior, 'allow');
  assert.equal(store.size, 0, 'the real evaluation spent the grant');
});

test('a preview still reports a DENY', () => {
  const engine = new PermissionEngine({
    rules: [{ id: 'd1', behavior: 'deny', capabilityId: 'terminal.execute' }],
  });
  const previewed = engine.preview(terminalCall('uptime', { policy: { write: true } }), 'bypass');
  assert.equal(previewed.behavior, 'deny');
  assert.equal(previewed.source, 'rule');
});

test('plan grants match the exact frozen invocation and are spent once', () => {
  const store = new InMemoryPlanGrantStore();
  const engine = new PermissionEngine({ rules: [], planGrants: store });
  const grantKey = { planId: 'p1', stepId: 's2', invocationHash: 'h-abc' };
  store.add(grantKey);
  const write = call({ policy: { write: true } });

  const first = engine.evaluate({ ...write, plan: grantKey }, 'confirm');
  assert.equal(first.behavior, 'allow');
  assert.equal(first.source, 'plan-grant');
  assert.match(first.reason, /s2/);

  // Spent on first use: a repeat of the same invocation falls to the mode default.
  const second = engine.evaluate({ ...write, plan: grantKey }, 'confirm');
  assert.equal(second.behavior, 'ask');
  assert.equal(second.source, 'mode');

  // A different (tampered) invocation hash never matches, and is not spent.
  store.add({ planId: 'p1', stepId: 's2', invocationHash: 'h-other' });
  const tampered = engine.evaluate(
    { ...write, plan: { planId: 'p1', stepId: 's2', invocationHash: 'h-tampered' } },
    'confirm',
  );
  assert.equal(tampered.behavior, 'ask');
  assert.equal(store.size, 1);

  // Without a plan key the grant store is not consulted at all.
  assert.equal(engine.evaluate(write, 'confirm').behavior, 'ask');
  assert.equal(store.size, 1);
});

// --- stage 5: mode defaults -------------------------------------------------------

test('mode defaults', () => {
  const engine = new PermissionEngine({ rules: [] });
  const write = call({ policy: { write: true } });
  const read = call();

  const observerWrite = engine.evaluate(write, 'observer');
  assert.equal(observerWrite.behavior, 'deny');
  assert.equal(observerWrite.reason, 'Observer mode blocks write operations.');
  assert.equal(observerWrite.source, 'mode');

  assert.equal(engine.evaluate(read, 'observer').behavior, 'allow');

  const confirmWrite = engine.evaluate(write, 'confirm');
  assert.equal(confirmWrite.behavior, 'ask');
  assert.equal(confirmWrite.reason, 'Write operations require approval in confirm mode.');
  assert.equal(engine.evaluate(read, 'confirm').behavior, 'allow');

  assert.equal(engine.evaluate(write, 'accept-edits').behavior, 'ask');
  assert.equal(engine.evaluate(write, 'bypass').behavior, 'allow');
  assert.equal(engine.evaluate(write, 'auto').behavior, 'allow'); // legacy auto -> bypass
});

test('accept-edits passes writes inside an approved scope', () => {
  const engine = new PermissionEngine({
    rules: [],
    isScopeApproved: candidate => candidate.hostId === 'h1',
  });
  assert.equal(engine.evaluate(call({ policy: { write: true }, hostId: 'h1' }), 'accept-edits').behavior, 'allow');
  assert.equal(engine.evaluate(call({ policy: { write: true }, hostId: 'h2' }), 'accept-edits').behavior, 'ask');
});

test('policy escape hatches are respected', () => {
  const engine = new PermissionEngine({ rules: [] });
  assert.equal(
    engine.evaluate(call({ policy: { write: true, bypassesObserverBlock: true } }), 'observer').behavior,
    'allow',
  );
  assert.equal(
    engine.evaluate(call({ policy: { write: true, bypassesApproval: true } }), 'confirm').behavior,
    'allow',
  );
});

// --- middleware integration (grant coexistence) -----------------------------------

test('a DENY rule blocks with no approval card even when a grant is stored', async () => {
  setActivePermissionGrants([grantFixture()]);
  try {
    const engine = new PermissionEngine({
      rules: [{
        id: 'deny-restart',
        behavior: 'deny',
        capabilityId: 'terminal.execute',
        commandPattern: 'systemctl *',
        reason: 'Restarts are forbidden by policy.',
      }],
    });
    const approval = recordingApproval(true);
    const middleware = createPermissionMiddleware({
      engine,
      permissionMode: 'confirm',
      requestApproval: approval.fn,
    });
    const outcome = await middleware.onActing!(actingContext(), async () => sentinel);
    assert.equal(outcome.output.type, 'execution-denied');
    assert.equal(outcome.isError, true);
    assert.equal(outcome.preview, 'Restarts are forbidden by policy.');
    assert.equal(approval.calls.length, 0);
  } finally {
    setActivePermissionGrants([]);
  }
});

test('ASK + a stored grant resolves allow with no card', async () => {
  setActivePermissionGrants([grantFixture()]);
  try {
    const engine = new PermissionEngine({
      rules: [{ id: 'ask-exec', behavior: 'ask', capabilityId: 'terminal.execute' }],
    });
    // The real approval gate is used deliberately: it consults the grant store.
    const middleware = createPermissionMiddleware({ engine, permissionMode: 'confirm' });
    const outcome = await middleware.onActing!(actingContext(), async () => sentinel);
    assert.equal(outcome, sentinel);
  } finally {
    setActivePermissionGrants([]);
  }
});

test('ASK without a grant asks; denial yields the standard message', async () => {
  setActivePermissionGrants([]);
  const engine = new PermissionEngine({
    rules: [{ id: 'ask-exec', behavior: 'ask', capabilityId: 'terminal.execute' }],
  });
  const approval = recordingApproval(false);
  const middleware = createPermissionMiddleware({
    engine,
    permissionMode: 'confirm',
    requestApproval: approval.fn,
  });
  const outcome = await middleware.onActing!(actingContext(), async () => sentinel);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.equal(outcome.preview, 'User denied tool execution.');

  assert.equal(approval.calls.length, 1);
  const [recorded] = approval.calls;
  assert.equal(recorded.toolCallId, 'call-1');
  assert.equal(recorded.toolName, 'terminal_execute');
  assert.equal(recorded.chatSessionId, 'chat-1');
  assert.equal(recorded.timeoutMs, undefined);
  assert.equal(recorded.capabilityId, 'terminal.execute');
  assert.equal(recorded.backend, 'policy-ops');
  assert.equal(recorded.opts, undefined); // rule-sourced asks may use grants
});

test('ASK without a grant asks; approval runs the executor', async () => {
  setActivePermissionGrants([]);
  const engine = new PermissionEngine({
    rules: [{ id: 'ask-exec', behavior: 'ask', capabilityId: 'terminal.execute' }],
  });
  const approval = recordingApproval(true);
  const middleware = createPermissionMiddleware({
    engine,
    permissionMode: 'confirm',
    requestApproval: approval.fn,
  });
  const outcome = await middleware.onActing!(actingContext(), async () => sentinel);
  assert.equal(outcome, sentinel);
  assert.equal(approval.calls.length, 1);
});

test('self-check-driven asks are bypass-immune (skipGrantCheck)', async () => {
  setActivePermissionGrants([grantFixture('plugin.deploy')]);
  try {
    const engine = new PermissionEngine({
      rules: [],
      selfChecks: {
        'plugin.deploy': () => ({ verdict: 'ask', reason: 'External write needs eyes.' }),
      },
    });
    const approval = recordingApproval(false);
    const middleware = createPermissionMiddleware({
      engine,
      permissionMode: 'bypass',
      requestApproval: approval.fn,
    });
    const outcome = await middleware.onActing!(
      actingContext(
        { permissionMode: 'bypass' },
        {
          toolName: 'plugin_deploy',
          capabilityId: 'plugin.deploy',
          args: {},
          policy: { write: true },
          external: true,
        },
      ),
      async () => sentinel,
    );
    assert.equal(outcome.output.type, 'execution-denied');
    assert.equal(outcome.preview, 'User denied tool execution.');
    assert.equal(approval.calls.length, 1);
    assert.deepEqual(approval.calls[0].opts, { skipGrantCheck: true });
  } finally {
    setActivePermissionGrants([]);
  }
});

test('the per-call permissionMode overrides the middleware default', async () => {
  setActivePermissionGrants([]);
  const engine = new PermissionEngine({ rules: [] });
  const middleware = createPermissionMiddleware({
    engine,
    permissionMode: 'bypass',
    requestApproval: recordingApproval(true).fn,
  });
  const outcome = await middleware.onActing!(
    actingContext(
      { permissionMode: 'observer' },
      { toolName: 'demo_write', capabilityId: 'demo.write', args: {}, policy: { write: true } },
    ),
    async () => sentinel,
  );
  assert.equal(outcome.output.type, 'execution-denied');
  assert.equal(outcome.preview, 'Observer mode blocks write operations.');
});

// --- onDecision audit hook ------------------------------------------------------

test('onDecision fires once per call for deny, approved ask and allow', async () => {
  setActivePermissionGrants([]);
  try {
    const engine = new PermissionEngine({
      rules: [
        {
          id: 'deny-exec',
          behavior: 'deny',
          capabilityId: 'terminal.execute',
          commandPattern: 'systemctl *',
          reason: 'Restarts are forbidden by policy.',
        },
        { id: 'ask-put', behavior: 'ask', capabilityId: 'sftp.put' },
      ],
    });
    const seen: Array<PermissionDecisionEvent & { chatSessionId: string }> = [];
    const middleware = createPermissionMiddleware({
      engine,
      permissionMode: 'confirm',
      requestApproval: recordingApproval(true).fn,
      onDecision: (ctx, event) => { seen.push({ ...event, chatSessionId: ctx.chatSessionId }); },
    });

    // DENY by rule.
    await middleware.onActing!(actingContext(), async () => sentinel);
    // ASK resolved as approved.
    await middleware.onActing!(
      actingContext(
        {},
        { toolCallId: 'call-2', toolName: 'sftp_put', capabilityId: 'sftp.put', args: { path: '/tmp/x' }, policy: { write: true } },
      ),
      async () => sentinel,
    );
    // ALLOW by mode default.
    await middleware.onActing!(
      actingContext(
        { permissionMode: 'bypass' },
        { toolCallId: 'call-3', toolName: 'demo_read', capabilityId: 'demo.read', args: {} },
      ),
      async () => sentinel,
    );

    assert.deepEqual(seen.map(event => event.decision.behavior), ['deny', 'ask', 'allow']);
    assert.equal(seen[0].decision.ruleId, 'deny-exec');
    assert.equal(seen[0].approval, undefined);
    assert.equal(seen[1].approval, 'approved');
    assert.equal(seen[2].decision.source, 'mode');
    assert.ok(seen.every(event => event.chatSessionId === 'chat-1'));
  } finally {
    setActivePermissionGrants([]);
  }
});

test('onDecision reports a denied approval before the synthetic refusal', async () => {
  setActivePermissionGrants([]);
  const engine = new PermissionEngine({
    rules: [{ id: 'ask-exec', behavior: 'ask', capabilityId: 'terminal.execute' }],
  });
  const seen: PermissionDecisionEvent[] = [];
  const middleware = createPermissionMiddleware({
    engine,
    permissionMode: 'confirm',
    requestApproval: recordingApproval(false).fn,
    onDecision: (_ctx, event) => { seen.push(event); },
  });
  const outcome = await middleware.onActing!(actingContext(), async () => sentinel);
  assert.equal(outcome.output.type, 'execution-denied');
  assert.equal(seen.length, 1);
  assert.equal(seen[0].decision.behavior, 'ask');
  assert.equal(seen[0].approval, 'denied');
});

// --- group targets --------------------------------------------------------------

test('a group target covers the group and every group nested below it', () => {
  const rule = { id: 'deny-prod-web', behavior: 'deny' as const, target: 'group:prod/web' };
  assert.ok(ruleMatches(rule, terminalCall('ls', { hostId: 'h1', groupPath: 'prod/web' })));
  assert.ok(ruleMatches(rule, terminalCall('ls', { hostId: 'h2', groupPath: 'prod/web/api' })));
  assert.ok(!ruleMatches(rule, terminalCall('ls', { hostId: 'h3', groupPath: 'prod/db' })));
  assert.ok(!ruleMatches(rule, terminalCall('ls', { hostId: 'h4', groupPath: 'prod' })));
  assert.ok(!ruleMatches(rule, terminalCall('ls', { hostId: 'h5' })), 'no group path → no match');
});

test('a group DENY beats a host ALLOW across stages', () => {
  const engine = new PermissionEngine({
    rules: [
      { id: 'deny-group', behavior: 'deny', target: 'group:prod/web' },
      { id: 'allow-host', behavior: 'allow', capabilityId: 'terminal.execute', target: 'host:h1' },
    ],
  });
  const decision = engine.evaluate(
    terminalCall('systemctl restart nginx', { hostId: 'h1', groupPath: 'prod/web' }),
    'bypass',
  );
  assert.equal(decision.behavior, 'deny');
  assert.equal(decision.ruleId, 'deny-group');
});

test('within one stage a host rule outranks a group rule', () => {
  const engine = new PermissionEngine({
    rules: [
      { id: 'ask-group', behavior: 'ask', target: 'group:prod/web' },
      { id: 'ask-host', behavior: 'ask', target: 'host:h1' },
    ],
  });
  assert.equal(
    engine.evaluate(terminalCall('ls', { hostId: 'h1', groupPath: 'prod/web' }), 'confirm').ruleId,
    'ask-host',
  );
  assert.equal(
    engine.evaluate(terminalCall('ls', { hostId: 'h2', groupPath: 'prod/web' }), 'confirm').ruleId,
    'ask-group',
  );
});

test('exceptHosts exempts a canary from a group rule', () => {
  const engine = new PermissionEngine({
    rules: [
      { id: 'ask-group', behavior: 'ask', target: 'group:prod/web', exceptHosts: ['h1'] },
    ],
  });
  assert.equal(
    engine.evaluate(terminalCall('ls', { hostId: 'h1', groupPath: 'prod/web' }), 'confirm').behavior,
    'allow',
  );
  assert.equal(
    engine.evaluate(terminalCall('ls', { hostId: 'h2', groupPath: 'prod/web' }), 'confirm').behavior,
    'ask',
  );
});
