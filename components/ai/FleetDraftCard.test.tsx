import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../application/i18n/I18nProvider';
import {
  _resetFleetDraftStoreForTests,
  applyFleetDraftPatch,
  markFleetDraftReleased,
  setFleetDraftContext,
} from '../../application/state/fleetDraftStore';
import { FleetDraftCard } from './FleetDraftCard';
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
];

function install(): void {
  _resetFleetDraftStoreForTests();
  setFleetDraftContext({ hosts: HOSTS, customGroups: ['prod/web'], groupConfigs: [] });
}

/** Everything a subtree renders as text, ignoring markup. */
function text(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  if (node && typeof node === 'object' && 'children' in node) {
    return text((node as { children?: unknown }).children);
  }
  return '';
}

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<I18nProvider locale="en">{node}</I18nProvider>);
  });
  return renderer;
}

function findByTestId(renderer: ReactTestRenderer, testId: string) {
  return renderer.root.findAll(
    node => node.props['data-testid'] === testId,
    { deep: true },
  );
}

/** A draft the operator would recognise: a goal, a target and one command. */
function compose(): void {
  applyFleetDraftPatch({ goal: 'Upgrade nginx to 1.25', targetKind: 'group', groupPath: 'prod/web' });
  applyFleetDraftPatch({
    steps: current => current.map(step => ({
      ...step,
      title: 'Upgrade nginx to 1.25',
      command: 'apt-get install -y nginx=1.25.*',
    })),
  });
}

test('the card names the goal, the target and the machines', async () => {
  install();
  compose();
  const renderer = await mount(<FleetDraftCard />);

  const rendered = text(renderer.toJSON());
  assert.match(rendered, /Upgrade nginx to 1\.25/);
  assert.match(rendered, /prod\/web/);
  assert.match(rendered, /3 host\(s\)/);
  assert.match(rendered, /Ready/);
});

test('the card says what each step will do', async () => {
  install();
  compose();
  applyFleetDraftPatch({
    steps: current => current.map(step => ({
      ...step,
      title: 'Upgrade nginx to 1.25',
      command: 'apt-get install -y nginx=1.25.*',
      strategy: 'batch',
      batchSize: 2,
      canaryHostIds: ['h1'],
    })),
  });

  const renderer = await mount(<FleetDraftCard />);
  const rendered = text(renderer.toJSON());
  assert.match(rendered, /1\. Upgrade nginx to 1\.25/);
  assert.match(rendered, /canary web-01/);
  assert.match(rendered, /2 batch\(es\) of <=2/);
});

test('the card lists what is still missing', async () => {
  install();
  // A goal and nothing else: the draft is worth showing, but it cannot be
  // released, so the card says what is missing.
  applyFleetDraftPatch({ goal: 'Upgrade nginx to 1.25' });
  const renderer = await mount(<FleetDraftCard />);

  const rendered = text(renderer.toJSON());
  assert.match(rendered, /Pick a target\./);
  assert.match(rendered, /Not ready/);
});

test('an empty draft shows nothing', async () => {
  install();
  const renderer = await mount(<FleetDraftCard />);

  assert.equal(findByTestId(renderer, 'fleet-draft-card').length, 0);
});

test('the card carries no approval button', async () => {
  install();
  compose();
  const renderer = await mount(<FleetDraftCard />);

  // The fleet panel is the only approval path. A button here would be a
  // second one, so the card has none at all.
  const buttons = renderer.root.findAll(node => node.type === 'button', { deep: true });
  assert.equal(buttons.length, 0);
  assert.equal(findByTestId(renderer, 'fleet-draft-card').length, 1);
});

test('a released draft steps aside for the rollout card', async () => {
  install();
  compose();
  let renderer = await mount(<FleetDraftCard />);
  assert.match(text(renderer.toJSON()), /Upgrade nginx to 1\.25/);

  await act(async () => { markFleetDraftReleased(); });
  assert.equal(findByTestId(renderer, 'fleet-draft-card').length, 0);
});

test('an edit brings the card back', async () => {
  install();
  compose();
  await act(async () => { markFleetDraftReleased(); });

  const renderer = await mount(<FleetDraftCard />);
  assert.equal(findByTestId(renderer, 'fleet-draft-card').length, 0);

  await act(async () => { applyFleetDraftPatch({ goal: 'Upgrade nginx to 1.26' }); });
  assert.match(text(renderer.toJSON()), /Upgrade nginx to 1\.26/);
});

test('the card follows an edit without being told to', async () => {
  install();
  compose();
  const renderer = await mount(<FleetDraftCard />);
  assert.match(text(renderer.toJSON()), /Upgrade nginx to 1\.25/);

  // The store is the truth: the card subscribes to it, so a change made
  // anywhere reaches it without a prop.
  await act(async () => {
    applyFleetDraftPatch({ goal: 'Rotate the CA' });
  });
  assert.match(text(renderer.toJSON()), /Rotate the CA/);
});
