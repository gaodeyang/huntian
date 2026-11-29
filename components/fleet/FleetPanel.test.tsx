import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../application/i18n/I18nProvider';
import { registerFleetRolloutHandoff } from '../../application/fleetRolloutBridge';
import {
  _resetFleetRunsStoreForTests,
  subscribeFleetRuns,
} from '../../application/state/fleetRunsStore';
import type { FleetRolloutDraft } from '../../application/state/fleetRolloutDraft';
import { FleetPanel } from './FleetPanel';
import {
  FleetRolloutRegistry,
  setFleetRolloutRegistry,
} from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import { FleetRunStore, type FleetRunRecord } from '../../infrastructure/ai/harness/fleet/runStore';
import type { Host } from '../../types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

function vaultHost(id: string, label: string, group?: string): Host {
  return {
    id,
    label,
    hostname: `10.0.0.${id.slice(1)}`,
    username: 'root',
    ...(group ? { group } : {}),
    tags: [],
    os: 'linux',
  };
}

const HOSTS: Host[] = [
  vaultHost('h1', 'web-01', 'prod/web'),
  vaultHost('h2', 'web-02', 'prod/web'),
  vaultHost('h3', 'web-03', 'prod/web/canary'),
  vaultHost('h4', 'db-01', 'prod/db'),
];

/** Everything a subtree renders as text, ignoring markup. */
function text(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  if (node && typeof node === 'object' && 'children' in node) {
    return text((node as { children?: unknown }).children);
  }
  return '';
}

function panel(): React.ReactElement {
  return (
    <I18nProvider locale="en">
      <FleetPanel hosts={HOSTS} customGroups={['prod/web', 'prod/db']} groupConfigs={[]} isActive />
    </I18nProvider>
  );
}

async function mountPanel(): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(panel());
  });
  return renderer;
}

function all(renderer: ReactTestRenderer, testId: string) {
  return renderer.root.findAll(node => node.props['data-testid'] === testId, { deep: true });
}

function one(renderer: ReactTestRenderer, testId: string) {
  return all(renderer, testId)[0];
}

function byId(renderer: ReactTestRenderer, id: string) {
  return renderer.root.findAll(node => node.props.id === id, { deep: true })[0];
}

function pickGroup(renderer: ReactTestRenderer, path: string) {
  const button = all(renderer, 'fleet-group').find(node => text(node) === path);
  assert.ok(button, `no group button for ${path}`);
  return button!;
}

/** Fills the three fields every valid draft needs, on the prod/web group. */
async function compose(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    pickGroup(renderer, 'prod/web').props.onClick();
    byId(renderer, 'fleet-goal').props.onChange({ target: { value: 'Upgrade nginx to 1.25' } });
    byId(renderer, 'fleet-command').props.onChange({
      target: { value: 'apt-get install -y nginx=1.25.*' },
    });
  });
}

function installRegistry(): FleetRolloutRegistry {
  let runs: FleetRunRecord[] = [];
  const registry = new FleetRolloutRegistry({
    runs: new FleetRunStore({
      storage: { read: () => runs, write: next => { runs = next; } },
      now: () => 1000,
    }),
    now: () => 1000,
  });
  setFleetRolloutRegistry(registry);
  return registry;
}

test('the group list is the vault tree, nested paths included', () => {
  const markup = renderToStaticMarkup(panel());
  assert.match(markup, /data-testid="fleet-groups"/);
  for (const path of ['prod', 'prod/web', 'prod/web/canary', 'prod/db']) {
    assert.ok(markup.includes(`>${path}<`), `the group list is missing ${path}`);
  }
});

test('a machine with no group still yields a topology', () => {
  // The group path the panel hands to `resolveGroupDefaults` is optional, and that
  // function splits it. The derivation runs before anything paints, so an ungrouped
  // machine took the whole panel down into the lazy-load boundary.
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <FleetPanel
        hosts={[vaultHost('h1', 'web-01', 'prod/web'), vaultHost('h9', 'lonely-01')]}
        customGroups={['prod/web']}
        groupConfigs={[]}
        isActive
      />
    </I18nProvider>,
  );
  assert.match(markup, /data-testid="fleet-topology"/);
});

test('picking a group lists its members, including the ones nested below it', async () => {
  const renderer = await mountPanel();
  assert.equal(all(renderer, 'fleet-member').length, 0, 'no group picked yet');

  await act(async () => { pickGroup(renderer, 'prod/web').props.onClick(); });

  const members = all(renderer, 'fleet-member').map(node => text(node));
  assert.deepEqual(members, [
    'web-0110.0.0.1',
    'web-0210.0.0.2',
    'web-0310.0.0.3',
  ]);
  assert.match(text(renderer.toJSON()), /3 host\(s\) in this group/);
});

test('an incomplete draft shows the harness verdict and cannot be sent', async () => {
  const renderer = await mountPanel();
  assert.equal(all(renderer, 'fleet-draft-errors').length, 1);
  assert.match(text(renderer.toJSON()), /A goal is required\./);
  assert.match(text(renderer.toJSON()), /Pick a group\./);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, true);
});

test('the preview is the one-line summary the approval card will show', async () => {
  const renderer = await mountPanel();
  await compose(renderer);

  // Tick web-01 as the canary and arm a command gate between the batches.
  await act(async () => {
    all(renderer, 'fleet-member')[0].findAll(node => node.type === 'input')[0].props.onChange();
    byId(renderer, 'fleet-gate').props.onChange({ target: { value: 'command' } });
  });
  await act(async () => {
    byId(renderer, 'fleet-gate-command').props.onChange({
      target: { value: 'curl -sf localhost/health' },
    });
  });

  assert.equal(all(renderer, 'fleet-draft-errors').length, 0);
  const summary = text(one(renderer, 'fleet-preview'));
  assert.match(summary, /3 host\(s\)/);
  assert.match(summary, /canary web-01/);
  assert.match(summary, /gate between batches: command/);
  assert.match(summary, /on failure: pause/);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, false);
});

test('"all at once" disables the fields a single batch would ignore, and says why', async () => {
  const renderer = await mountPanel();
  await compose(renderer);
  await act(async () => {
    byId(renderer, 'fleet-strategy').props.onChange({ target: { value: 'all' } });
  });

  assert.equal(all(renderer, 'fleet-all-hint').length, 1);
  assert.equal(byId(renderer, 'fleet-batch-size').props.disabled, true);
  assert.equal(byId(renderer, 'fleet-gate').props.disabled, true);
  const canaryBoxes = all(renderer, 'fleet-member')
    .flatMap(node => node.findAll(child => child.type === 'input'));
  assert.equal(canaryBoxes.length, 3);
  assert.ok(canaryBoxes.every(box => box.props.disabled === true));
  // The frozen plan drops them too, so the preview must not promise a canary.
  assert.ok(!text(one(renderer, 'fleet-preview')).includes('canary'));
});

test('submitting hands the draft to the Huntian chat and reports what came back', async () => {
  const seen: FleetRolloutDraft[] = [];
  const unregister = registerFleetRolloutHandoff(draft => {
    seen.push(draft);
    return { ok: false, reason: 'plan-in-flight' };
  });

  const renderer = await mountPanel();
  await compose(renderer);
  await act(async () => { one(renderer, 'fleet-submit').props.onClick(); });

  assert.equal(seen.length, 1);
  assert.equal(seen[0].goal, 'Upgrade nginx to 1.25');
  assert.equal(seen[0].group, 'prod/web');
  assert.equal(seen[0].command, 'apt-get install -y nginx=1.25.*');
  assert.equal(seen[0].strategy, 'batch');
  assert.equal(seen[0].batchSize, 2);
  assert.match(text(renderer.toJSON()), /a chat holds one plan at a time/i);
  unregister();
});

test('the history shows each run, its gates, and export only where there is a session', () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  registry.begin({
    planId: 'plan-1',
    title: 'Upgrade nginx',
    chatSessionId: 'chat-1',
    groupPath: 'prod/web',
    hosts: [{ hostId: 'h1', label: 'web-01', hostname: '10.0.0.1', stepId: 's1' }],
  });
  const second = registry.begin({
    planId: 'plan-2',
    title: 'Rotate keys',
    hosts: [{ hostId: 'h4', label: 'db-01', hostname: '10.0.0.4', stepId: 's1' }],
  });
  registry.recordGate(second.runId, {
    stepId: 's1', batch: 0, kind: 'command', passed: false, reason: 'probe exited 7',
  });
  const unsubscribe = subscribeFleetRuns(() => {});

  const markup = renderToStaticMarkup(panel());
  assert.match(markup, /Upgrade nginx/);
  assert.match(markup, /Rotate keys/);
  assert.match(markup, /Batch 0 · command gate: failed — probe exited 7/);
  // A run without a chat session has no audit file to export.
  assert.equal(markup.split('fleet-export-audit').length - 1, 1);

  unsubscribe();
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
});
