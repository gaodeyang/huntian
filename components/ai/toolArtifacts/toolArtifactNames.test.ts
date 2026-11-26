import test from 'node:test';
import assert from 'node:assert/strict';

import {
  inferArtifactToolNameFromCliArgs,
  normalizeArtifactToolName,
} from './toolArtifactNames.ts';

test('normalizeArtifactToolName unwraps MCP server prefixes', () => {
  assert.equal(
    normalizeArtifactToolName('mcp__huntian__vault_notes_create'),
    'vault_notes_create',
  );
  assert.equal(
    normalizeArtifactToolName('mcp__huntian-remote-hosts__terminal_read_context'),
    'terminal_read_context',
  );
});

test('normalizeArtifactToolName unwraps OpenCode server prefixes', () => {
  assert.equal(
    normalizeArtifactToolName('huntian-remote-hosts_vault_notes_get'),
    'vault_notes_get',
  );
  assert.equal(
    normalizeArtifactToolName('huntian-remote-hosts_vault_hosts_list'),
    'vault_hosts_list',
  );
  assert.equal(
    normalizeArtifactToolName('huntian-remote-hosts_terminal_read_context'),
    'terminal_read_context',
  );
});

test('normalizeArtifactToolName unwraps Copilot server prefixes', () => {
  assert.equal(
    normalizeArtifactToolName('huntian-remote-hosts-vault_notes_list'),
    'vault_notes_list',
  );
  assert.equal(
    normalizeArtifactToolName('huntian-remote-hosts-terminal_read_context'),
    'terminal_read_context',
  );
});

test('inferArtifactToolNameFromCliArgs maps Huntian CLI artifact commands', () => {
  assert.equal(
    inferArtifactToolNameFromCliArgs({
      command: `/bin/zsh -lc '"/Applications/Huntian.app/huntian-ai" vault host get --host-id host_1 --json'`,
    }),
    'host_get',
  );
  assert.equal(
    inferArtifactToolNameFromCliArgs({
      command: `/bin/zsh -lc '"/Applications/Huntian.app/huntian-ai" notes import --file-name runbook.md --content-stdin --json'`,
    }),
    'vault_notes_import',
  );
  assert.equal(
    inferArtifactToolNameFromCliArgs({
      command: `/bin/zsh -lc '"/Applications/Huntian.app/huntian-ai" --json notes list'`,
    }),
    'vault_notes_list',
  );
  assert.equal(
    inferArtifactToolNameFromCliArgs({
      command: 'huntian-ai notes list --json',
    }),
    'vault_notes_list',
  );
  assert.equal(
    inferArtifactToolNameFromCliArgs({
      command: 'huntian-ai notes --group "ops team" import --content-stdin --json',
    }),
    'vault_notes_import',
  );
  assert.equal(
    inferArtifactToolNameFromCliArgs({
      command: '& "C:\\Program Files\\Huntian\\huntian-ai.cmd" notes import --attachment-index 0 --json',
    }),
    'vault_notes_import',
  );
});
