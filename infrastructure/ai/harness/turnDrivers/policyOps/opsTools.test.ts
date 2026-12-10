import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolDeclarations, createPolicyOpsToolsBundle, inputShapeToJsonSchema } from './opsTools';
import { buildHuntianSystemPrompt } from './promptBuilder';
import type { PolicyOpsToolSpec } from './opsTools';
import type { TerminalSessionInfo } from '../types';
import type { HuntianBridge } from '../../../agentBridge';
import type { ExecutorContext } from '../../../agentBridge';
import { applyResetEquippedTools, createEquippedToolsController } from './opsTools/toolGroups';
import { LIST_EQUIPPED_TOOLS_NAME, RESET_EQUIPPED_TOOLS_NAME } from './opsTools/metaTools';
import { ASK_USER_TOOL_NAME } from './opsTools/askUserTool';
import { PLAN_PROPOSE_TOOL_NAME, PLAN_RESUME_TOOL_NAME } from './opsTools/planTools';
import { TODO_READ_TOOL_NAME, TODO_WRITE_TOOL_NAME } from './opsTools/todoTools';
import {
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  MEMORY_UPDATE_TOOL_NAME,
  SKILL_PROPOSE_TOOL_NAME,
} from '../../memory/memoryTools';
import sidebarToolSpecs from '../../generated/sidebarToolSpecs.json';

test('inputShapeToJsonSchema maps the closed catalog shape domain', () => {
  const schema = inputShapeToJsonSchema({
    command: { type: 'string', description: 'Shell command' },
    timeoutMs: { type: 'number', optional: true },
    sessionId: { type: 'string' },
  });
  assert.deepEqual(schema, {
    type: 'object',
    properties: {
      command: { type: 'string', description: 'Shell command' },
      timeoutMs: { type: 'number' },
      sessionId: { type: 'string' },
    },
    required: ['command', 'sessionId'],
    additionalProperties: false,
  });
});

test('inputShapeToJsonSchema omits required when every field is optional', () => {
  const schema = inputShapeToJsonSchema({ a: { type: 'string', optional: true } });
  assert.equal(schema.required, undefined);
});

test('buildToolDeclarations produces provider-layer function tools', () => {
  const spec: PolicyOpsToolSpec = {
    capabilityId: 'terminal.execute',
    toolName: 'terminal_execute',
    rpcMethod: 'terminal.execute',
    description: 'Run a command',
    inputShape: { sessionId: { type: 'string' }, command: { type: 'string' } },
    policy: { write: true, bypassesApproval: false },
  };
  const declarations = buildToolDeclarations([spec]);
  assert.equal(declarations.length, 1);
  assert.equal(declarations[0].type, 'function');
  assert.equal(declarations[0].name, 'terminal_execute');
  assert.equal(declarations[0].description, 'Run a command');
  assert.deepEqual(declarations[0].inputSchema.required, ['sessionId', 'command']);
});

const hosts: TerminalSessionInfo[] = [{
  sessionId: 'sess-1',
  hostId: 'host-1',
  hostname: '10.0.0.1',
  label: 'prod-web',
  os: 'linux',
  username: 'root',
  shellType: 'bash',
  connected: true,
}];

test('system prompt identifies the agent as 浑天 huntian-AI and never as Catty', () => {
  const prompt = buildHuntianSystemPrompt({
    scopeType: 'global',
    hosts,
    permissionMode: 'confirm',
  });
  assert.ok(prompt.includes('浑天 huntian-AI'));
  assert.ok(prompt.includes('never introduce yourself as any other assistant'));
  assert.ok(!prompt.includes('Catty'));
  assert.ok(!prompt.includes('catty'));
});

test('system prompt keeps the prompt-cache scope boundary', () => {
  const prompt = buildHuntianSystemPrompt({
    scopeType: 'workspace',
    scopeLabel: 'infra',
    hosts,
    permissionMode: 'auto',
    webSearchEnabled: true,
  });
  // createAgentPromptCache splits on this exact boundary; drifting breaks the cache.
  assert.ok(prompt.includes('\n\n## Current Scope'));
  assert.ok(prompt.includes('workspace **infra**'));
  assert.ok(prompt.includes('`sess-1`'));
  assert.ok(prompt.includes('## Permission Mode: auto'));
  assert.ok(prompt.includes('## Web Search'));
  assert.ok(prompt.includes('Safety Reminder'));
});

test('system prompt teaches ask_user for missing human decisions', () => {
  const prompt = buildHuntianSystemPrompt({
    scopeType: 'global',
    hosts,
    permissionMode: 'confirm',
  });
  assert.ok(prompt.includes('`ask_user`'));
  assert.ok(prompt.includes('Never use `ask_user` to seek approval'));
});

test('system prompt teaches the fleet rollout path, and only names real tools', () => {
  const prompt = buildHuntianSystemPrompt({ scopeType: 'global', hosts, permissionMode: 'confirm' });
  assert.ok(prompt.includes('**Fleet rollouts (many machines at once):**'));
  // The group carve-out has to beat the "stay inside your open sessions" rule,
  // or the model asks the user to open every machine instead of proposing a
  // rollout.
  assert.ok(prompt.includes('The one exception is a plan step that targets a host group'));
  assert.ok(prompt.includes('without any session being open'));

  const known = new Set(sidebarToolSpecs.map(spec => spec.toolName));
  const mentioned = [...prompt.matchAll(/`(fleet_[a-z_]+)`/g)].map(match => match[1]);
  assert.ok(mentioned.length >= 6, `the prompt should name the fleet tools, saw ${mentioned.length}`);
  for (const toolName of mentioned) {
    assert.ok(known.has(toolName), `${toolName} is not a catalog tool the agent can call`);
  }
});

test('system prompt teaches the rollout draft as something to write, not to release', () => {
  const prompt = buildHuntianSystemPrompt({ scopeType: 'global', hosts, permissionMode: 'confirm' });
  assert.ok(prompt.includes('**Rollout drafts (the release being composed):**'));
  assert.ok(prompt.includes('`fleet_draft_get`'));
  assert.ok(prompt.includes('`fleet_draft_set`'));
  // The panel is the only approval path: the agent edits the draft and stops.
  assert.ok(prompt.includes('You cannot release the draft'));
  assert.ok(prompt.includes('the user approves it there'));
});

test('a delegated turn is never told about the fleet tools it cannot call', () => {
  const prompt = buildHuntianSystemPrompt({
    scopeType: 'global',
    hosts,
    permissionMode: 'confirm',
    delegated: true,
  });
  assert.ok(!prompt.includes('fleet_rollout_status'));
  assert.ok(!prompt.includes('plan_propose'));
  assert.ok(!prompt.includes('fleet_draft_get'));
});

test('system prompt renders permission-mode rules and empty-session guidance', () => {
  const observer = buildHuntianSystemPrompt({
    scopeType: 'terminal',
    scopeLabel: 'db-1',
    hosts: [],
    permissionMode: 'observer',
  });
  assert.ok(observer.includes('**observer** mode'));
  assert.ok(observer.includes('No terminal sessions are currently available'));
  assert.ok(observer.includes('single terminal session: **db-1**'));
  assert.ok(!observer.includes('## Web Search'));

  const confirm = buildHuntianSystemPrompt({ scopeType: 'global', hosts, permissionMode: 'confirm' });
  assert.ok(confirm.includes('**confirm** mode'));
  assert.ok(confirm.includes('approval system handles it'));
});

// --- the equipped set drives the provider declarations (spec.md §6) -------------

function buildBundle() {
  const equipped = createEquippedToolsController('chat-equipped');
  const bundle = createPolicyOpsToolsBundle({
    bridge: {} as HuntianBridge,
    getExecutorContext: (() => ({ sessions: [] })) as unknown as () => ExecutorContext,
    permissionMode: 'confirm',
    chatSessionId: 'chat-equipped',
    equipped,
    todoPersistence: {
      read: async () => undefined,
      write: async () => undefined,
    },
  });
  return { bundle, equipped };
}

test('the provider-level declaration tracks the equipped set', () => {
  const { bundle, equipped } = buildBundle();
  const names = () => bundle.buildDeclarations().map(declaration => declaration.name);

  assert.ok(names().includes('terminal_execute'));
  assert.ok(names().includes('sftp_list'));
  // The harness protocol tools are never governed by a group.
  assert.ok(names().includes('ask_user'));
  assert.ok(names().includes(RESET_EQUIPPED_TOOLS_NAME));
  assert.ok(names().includes(LIST_EQUIPPED_TOOLS_NAME));
  assert.ok(names().includes(TODO_WRITE_TOOL_NAME));
  assert.ok(names().includes(TODO_READ_TOOL_NAME));

  equipped.set(applyResetEquippedTools(equipped.get(), ['terminal']).equipped);

  assert.ok(names().includes('terminal_execute'));
  assert.ok(!names().includes('sftp_list'));
  assert.ok(!names().includes('url_fetch'));
  // The protocol tools survive a reset.
  assert.ok(names().includes('ask_user'));
  assert.ok(names().includes(RESET_EQUIPPED_TOOLS_NAME));
});

test('the executable tool map follows the equipped set', () => {
  const { bundle, equipped } = buildBundle();
  assert.ok(bundle.buildTools().terminal_execute);
  assert.ok(bundle.buildTools().sftp_list);

  equipped.set(applyResetEquippedTools(equipped.get(), ['terminal']).equipped);

  assert.ok(bundle.buildTools().terminal_execute);
  assert.equal(bundle.buildTools().sftp_list, undefined);
  assert.equal(bundle.isToolEquipped('sftp_list'), false);
  assert.equal(bundle.isKnownTool('sftp_list'), true);
  assert.equal(bundle.isKnownTool('not_a_tool'), false);
  assert.equal(bundle.isToolEquipped('ask_user'), true);
});

// --- the memory tools equip only when the driver wires them (huntianAgent.md §memory) ---

const MEMORY_TOOL_NAMES = [
  MEMORY_PROPOSE_TOOL_NAME,
  MEMORY_UPDATE_TOOL_NAME,
  MEMORY_RECALL_TOOL_NAME,
  SKILL_PROPOSE_TOOL_NAME,
];

test('memory tools are absent without memory deps and never catalog capabilities', () => {
  const equipped = createEquippedToolsController('chat-mem-plain');
  const bundle = createPolicyOpsToolsBundle({
    bridge: {} as HuntianBridge,
    getExecutorContext: (() => ({ sessions: [] })) as unknown as () => ExecutorContext,
    permissionMode: 'confirm',
    chatSessionId: 'chat-mem-plain',
    equipped,
  });
  const names = bundle.buildDeclarations().map(declaration => declaration.name);
  for (const toolName of MEMORY_TOOL_NAMES) {
    assert.equal(names.includes(toolName), false, toolName);
    assert.equal(bundle.buildTools()[toolName], undefined, toolName);
    assert.equal(bundle.isKnownTool(toolName), false, toolName);
  }
});

test('memory deps equip all four memory tools and they survive a group reset', () => {
  const equipped = createEquippedToolsController('chat-mem-wired');
  const bundle = createPolicyOpsToolsBundle({
    bridge: {} as HuntianBridge,
    getExecutorContext: (() => ({ sessions: [] })) as unknown as () => ExecutorContext,
    permissionMode: 'confirm',
    chatSessionId: 'chat-mem-wired',
    equipped,
    memory: { getTurnHosts: () => [] },
  });

  const names = bundle.buildDeclarations().map(declaration => declaration.name);
  for (const toolName of MEMORY_TOOL_NAMES) {
    assert.ok(names.includes(toolName), toolName);
    assert.ok(bundle.buildTools()[toolName], toolName);
    assert.equal(bundle.isToolEquipped(toolName), true, toolName);
    // Harness-local meta tools never join specs/specByToolName (no codegen, no catalog).
    assert.equal(bundle.specByToolName.has(toolName), false, toolName);
  }

  // Like ask_user and todo, the memory tools are protocol tools: no group governs them.
  equipped.set(applyResetEquippedTools(equipped.get(), ['terminal']).equipped);
  const afterReset = bundle.buildDeclarations().map(declaration => declaration.name);
  for (const toolName of MEMORY_TOOL_NAMES) {
    assert.ok(afterReset.includes(toolName), toolName);
  }
});

test('a turn nobody is watching may not ask a question or propose a plan', () => {
  // A question needs a transcript to be answered in and a proposal needs a
  // plan store the operator is watching; an unattended turn has neither, so
  // the three tools are left out of the surface entirely.
  const equipped = createEquippedToolsController('chat-unattended');
  const bundle = createPolicyOpsToolsBundle({
    bridge: {} as HuntianBridge,
    getExecutorContext: (() => ({ sessions: [] })) as unknown as () => ExecutorContext,
    permissionMode: 'confirm',
    chatSessionId: 'chat-unattended',
    equipped,
    noQuestions: true,
  });

  const names = bundle.buildDeclarations().map(declaration => declaration.name);
  for (const toolName of [ASK_USER_TOOL_NAME, PLAN_PROPOSE_TOOL_NAME, PLAN_RESUME_TOOL_NAME]) {
    assert.equal(names.includes(toolName), false, toolName);
    assert.equal(bundle.buildTools()[toolName], undefined, toolName);
    assert.equal(bundle.isKnownTool(toolName), false, toolName);
  }
});

test('a watched turn keeps the tools that need a human', () => {
  const equipped = createEquippedToolsController('chat-watched');
  const bundle = createPolicyOpsToolsBundle({
    bridge: {} as HuntianBridge,
    getExecutorContext: (() => ({ sessions: [] })) as unknown as () => ExecutorContext,
    permissionMode: 'confirm',
    chatSessionId: 'chat-watched',
    equipped,
  });

  const names = bundle.buildDeclarations().map(declaration => declaration.name);
  assert.ok(names.includes(ASK_USER_TOOL_NAME), ASK_USER_TOOL_NAME);
});
