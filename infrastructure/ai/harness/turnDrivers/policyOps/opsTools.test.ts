import test from 'node:test';
import assert from 'node:assert/strict';

import { buildToolDeclarations, inputShapeToJsonSchema } from './opsTools';
import { buildHuntianSystemPrompt } from './promptBuilder';
import type { PolicyOpsToolSpec } from './opsTools';
import type { TerminalSessionInfo } from '../types';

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

test('system prompt identifies the agent as 混天 huntian-AI and never as Catty', () => {
  const prompt = buildHuntianSystemPrompt({
    scopeType: 'global',
    hosts,
    permissionMode: 'confirm',
  });
  assert.ok(prompt.includes('混天 huntian-AI'));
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
  // createCattyPromptCache splits on this exact boundary; drifting breaks the cache.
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
