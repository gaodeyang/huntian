import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../application/i18n/I18nProvider';
import {
  _resetFleetRunsStoreForTests,
  subscribeFleetRuns,
} from '../../application/state/fleetRunsStore';
import {
  _resetFleetTopologyStoreForTests,
  getFleetTopologyScope,
} from '../../application/state/fleetTopologyStore';
import {
  _resetFleetPanelControllerForTests,
  answerFleetPanelInteraction,
  getFleetPanelRolloutState,
} from '../../application/state/fleetPlanController';
import {
  _resetFleetDraftStoreForTests,
  applyFleetDraftPatch,
  getFleetDraftSnapshot,
  setFleetDraftContext,
} from '../../application/state/fleetDraftStore';
import { FleetPanel } from './FleetPanel';
import {
  FleetRolloutRegistry,
  setFleetRolloutRegistry,
} from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import { FleetRunStore, type FleetRunRecord } from '../../infrastructure/ai/harness/fleet/runStore';
import {
  clearAllInteractions,
  getPendingInteractionRequests,
} from '../../infrastructure/ai/shared/interaction/gate';
import type { Host } from '../../types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

function vaultHost(id: string, label: string, group?: string, tags: string[] = []): Host {
  return {
    id,
    label,
    hostname: `10.0.0.${id.slice(1)}`,
    username: 'root',
    ...(group ? { group } : {}),
    tags,
    os: 'linux',
  };
}

const HOSTS: Host[] = [
  vaultHost('h1', 'web-01', 'prod/web'),
  vaultHost('h2', 'web-02', 'prod/web'),
  vaultHost('h3', 'web-03', 'prod/web/canary'),
  vaultHost('h4', 'db-01', 'prod/db'),
  vaultHost('h5', 'stg-01', 'staging/web'),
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
  _resetFleetTopologyStoreForTests();
  // The draft lives in a store, so it outlives the panel. Each case starts
  // from a fresh one.
  _resetFleetDraftStoreForTests();
  setFleetDraftContext({ hosts: HOSTS, customGroups: ['prod/web', 'prod/db'], groupConfigs: [] });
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

/** Waits for a condition the controller settles outside React's own ticks. */
async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() > deadline) throw new Error('timed out waiting for the condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

function scopeOption(renderer: ReactTestRenderer, scope: string) {
  const button = all(renderer, 'fleet-scope-option').find(node => node.props['data-scope'] === scope);
  assert.ok(button, `no scope option for ${scope}`);
  return button!;
}

async function pickScope(renderer: ReactTestRenderer, scope: string): Promise<void> {
  await act(async () => { scopeOption(renderer, scope).props.onClick(); });
}

async function openComposer(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => { one(renderer, 'fleet-compose').props.onClick(); });
}

/** Fills the three fields every valid draft needs, on the prod/web group. */
async function compose(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => {
    byId(renderer, 'fleet-target-group').props.onChange({ target: { value: 'prod/web' } });
    byId(renderer, 'fleet-goal').props.onChange({ target: { value: 'Upgrade nginx to 1.25' } });
  });
  // The command lives on the step tab, not on the target one.
  await act(async () => { one(renderer, 'fleet-drawer-tab-step').props.onClick(); });
  await act(async () => {
    one(renderer, 'fleet-step-title').props.onChange({ target: { value: 'Upgrade nginx to 1.25' } });
    one(renderer, 'fleet-step-command').props.onChange({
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

test('the scope chips name every environment and the aggregate view', async () => {
  const renderer = await mountPanel();
  const options = all(renderer, 'fleet-scope-option');
  assert.deepEqual(
    options.map(node => node.props['data-scope']),
    ['all', 'prod', 'staging'],
  );
  // The aggregate view counts every machine; an environment counts its own.
  assert.match(text(options[0]), /All environments5$/);
  assert.match(text(options[1]), /prod4$/);
  assert.match(text(options[2]), /staging1$/);
});

test('choosing an environment narrows the panel to that environment', async () => {
  const renderer = await mountPanel();
  assert.match(text(renderer.toJSON()), /5 host\(s\)/);

  await pickScope(renderer, 'prod');
  assert.match(text(renderer.toJSON()), /4 host\(s\)/);
  // The canvas keeps its own picture per environment.
  assert.equal(getFleetTopologyScope(), 'prod');

  await pickScope(renderer, 'staging');
  assert.match(text(renderer.toJSON()), /1 host\(s\)/);
  assert.equal(getFleetTopologyScope(), 'staging');
});

test('an environment offers its own groups and not the other one\'s', async () => {
  const renderer = await mountPanel();
  await pickScope(renderer, 'staging');
  await openComposer(renderer);

  const options = byId(renderer, 'fleet-target-group').findAll(node => node.type === 'option', { deep: true });
  const values = options.map(option => option.props.value);
  assert.ok(values.includes('staging'));
  assert.ok(!values.includes('prod/web'));
});

test('the composer opens on the target tab and shows the group\'s members', async () => {
  const renderer = await mountPanel();
  await pickScope(renderer, 'prod');
  await openComposer(renderer);

  assert.equal(all(renderer, 'fleet-drawer-tab-target')[0].props['aria-pressed'], true);
  assert.equal(all(renderer, 'fleet-target-member').length, 0);

  await act(async () => {
    byId(renderer, 'fleet-target-group').props.onChange({ target: { value: 'prod/web' } });
  });
  const members = all(renderer, 'fleet-target-member').map(node => text(node));
  assert.deepEqual(members, [
    'web-0110.0.0.1',
    'web-0210.0.0.2',
    'web-0310.0.0.3',
  ]);
});

test('an incomplete draft shows the harness verdict and cannot be sent', async () => {
  const renderer = await mountPanel();
  await openComposer(renderer);
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-draft-errors').length, 1);
  assert.match(text(renderer.toJSON()), /A goal is required\./);
  assert.match(text(renderer.toJSON()), /Pick a target\./);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, true);
});

test('the preview says the shape of the step in the words of the operator', async () => {
  const renderer = await mountPanel();
  await openComposer(renderer);
  await compose(renderer);

  // Tick web-01 as the canary and arm a command gate between the batches.
  await act(async () => {
    all(renderer, 'fleet-canary')[0].findAll(node => node.type === 'input')[0].props.onChange();
    one(renderer, 'fleet-step-gate').props.onChange({ target: { value: 'command' } });
  });
  await act(async () => {
    one(renderer, 'fleet-step-gate-command').props.onChange({
      target: { value: 'curl -sf localhost/health' },
    });
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-draft-errors').length, 0);
  const summary = text(one(renderer, 'fleet-preview'));
  assert.match(summary, /3 host\(s\)/);
  assert.match(summary, /canary web-01/);
  // The canary is a batch of its own, so three machines in twos make two.
  assert.match(summary, /2 batch\(es\) of <=2/);
  assert.match(summary, /gate between batches: command/);
  // The failure policy reads as the operator set it, not as the harness's word.
  assert.match(summary, /on failure: Pause and wait for me/);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, false);
});

test('the preview says what each step of the pipeline will do', async () => {
  const renderer = await mountPanel();
  await openComposer(renderer);
  await compose(renderer);

  // A second step: stop the service, then push the new config.
  await act(async () => { one(renderer, 'fleet-step-add').props.onClick(); });
  await act(async () => {
    all(renderer, 'fleet-step-title')[1].props.onChange({ target: { value: 'Sync the config' } });
    all(renderer, 'fleet-step-kind')[1].props.onChange({ target: { value: 'upload' } });
  });
  await act(async () => {
    // Only the second step is a file step, so it is the only one with paths.
    all(renderer, 'fleet-step-local')[0].props.onChange({ target: { value: '/tmp/nginx.conf' } });
    all(renderer, 'fleet-step-remote')[0].props.onChange({
      target: { value: '/etc/nginx/nginx.conf' },
    });
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-draft-errors').length, 0);
  const lines = text(one(renderer, 'fleet-preview'));
  assert.match(lines, /1\. Upgrade nginx to 1\.25/);
  assert.match(lines, /2\. Sync the config/);
});

test('a step with no command is refused, and the panel says which step', async () => {
  const renderer = await mountPanel();
  await openComposer(renderer);
  await compose(renderer);
  // The second step is still blank.
  await act(async () => { one(renderer, 'fleet-step-add').props.onClick(); });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  const errors = all(renderer, 'fleet-draft-errors');
  assert.equal(errors.length, 1);
  const lines = text(errors[0]);
  assert.match(lines, /Step 2/);
  assert.match(lines, /A command is required/);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, true);
});

test('"all at once" disables the fields a single batch would ignore, and says why', async () => {
  const renderer = await mountPanel();
  await openComposer(renderer);
  await compose(renderer);
  await act(async () => {
    one(renderer, 'fleet-step-strategy').props.onChange({ target: { value: 'all' } });
  });

  assert.equal(all(renderer, 'fleet-all-hint').length, 1);
  assert.equal(one(renderer, 'fleet-step-batch-size').props.disabled, true);
  assert.equal(one(renderer, 'fleet-step-gate').props.disabled, true);
  const canaryBoxes = all(renderer, 'fleet-canary')
    .flatMap(node => node.findAll(child => child.type === 'input'));
  assert.equal(canaryBoxes.length, 3);
  assert.ok(canaryBoxes.every(box => box.props.disabled === true));
});

test('submitting raises the panel\'s own approval card — the draft never reaches the chat', async (t) => {
  t.after(() => {
    clearAllInteractions();
    _resetFleetPanelControllerForTests();
  });

  const renderer = await mountPanel();
  await openComposer(renderer);
  await compose(renderer);
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });
  await act(async () => { one(renderer, 'fleet-submit').props.onClick(); });

  // The card is the panel's own, and it is on screen in the panel.
  assert.equal(all(renderer, 'fleet-approval').length, 1);
  const pending = getPendingInteractionRequests();
  assert.equal(pending.length, 1);
  const card = pending[0];
  assert.equal(card.kind, 'plan-approval');
  assert.equal(card.source, 'fleet-panel');
  assert.equal(card.title, 'Upgrade nginx to 1.25');
  assert.equal(card.steps?.length, 1);
  const step = card.steps![0];
  assert.equal(step.title, 'Upgrade nginx to 1.25');
  assert.equal(step.invocation?.capabilityId, 'terminal.execute');
  assert.equal(step.invocation?.args.command, 'apt-get install -y nginx=1.25.*');
  // The card names the machines, so a group that gains one cannot widen the
  // release behind the operator's back.
  assert.deepEqual(step.hosts, ['h1', 'h2', 'h3']);

  // The chat renders the 'huntian' source only, so this card stays in the panel.
  assert.notEqual(card.source, 'huntian');

  // Answering the card releases the release: the plan is approved and the run
  // starts. The run stops at the bridge — a renderer test has no SSH — which
  // is the last thing this test can reach.
  await act(async () => {
    answerFleetPanelInteraction(card.interactionId, { decisions: { [step.id]: 'approved' } });
    await waitFor(() => getFleetPanelRolloutState().phase !== 'awaiting-approval');
  });
  assert.equal(getPendingInteractionRequests().length, 0);
  const rollout = getFleetPanelRolloutState();
  assert.equal(rollout.phase, 'failed');
  assert.match(rollout.error ?? '', /bridge/i);
});

test('the history belongs to the environment it ran in', async () => {
  _resetFleetRunsStoreForTests();
  const registry = installRegistry();
  registry.begin({
    planId: 'plan-1',
    title: 'Upgrade nginx',
    chatSessionId: 'chat-1',
    groupPath: 'prod/web',
    hosts: [{ hostId: 'h1', label: 'web-01', hostname: '10.0.0.1', stepId: 's1' }],
  });
  registry.begin({
    planId: 'plan-2',
    title: 'Try the new build',
    groupPath: 'staging/web',
    hosts: [{ hostId: 'h5', label: 'stg-01', hostname: '10.0.0.5', stepId: 's1' }],
  });
  const unsubscribe = subscribeFleetRuns(() => {});

  const renderer = await mountPanel();
  await act(async () => { one(renderer, 'fleet-history-toggle').props.onClick(); });

  // The aggregate view shows every environment's rollouts.
  const aggregate = text(renderer.toJSON());
  assert.match(aggregate, /Upgrade nginx/);
  assert.match(aggregate, /Try the new build/);

  // A scope shows its own rollouts and nobody else's.
  await pickScope(renderer, 'prod');
  const scoped = text(renderer.toJSON());
  assert.match(scoped, /Upgrade nginx/);
  assert.ok(!scoped.includes('Try the new build'));

  unsubscribe();
  _resetFleetRunsStoreForTests();
  setFleetRolloutRegistry(undefined);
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

test('the drawer writes into the draft store, so the conversation can read it', async () => {
  const renderer = await mountPanel();
  await openComposer(renderer);

  // Nothing has been composed yet, so the draft says nothing.
  assert.equal(getFleetDraftSnapshot().hasContent, false);

  await act(async () => {
    byId(renderer, 'fleet-target-group').props.onChange({ target: { value: 'prod/web' } });
    byId(renderer, 'fleet-goal').props.onChange({ target: { value: 'Upgrade nginx' } });
  });

  const state = getFleetDraftSnapshot();
  assert.equal(state.draft.goal, 'Upgrade nginx');
  assert.equal(state.draft.groupPath, 'prod/web');
  assert.equal(state.hasContent, true);
  // The store resolves in the panel's scope, so the count is the panel's count.
  assert.deepEqual(state.hostIds, ['h1', 'h2', 'h3']);
  assert.equal(state.summary.hostCount, 3);
});

test('submitting marks the draft released, and an edit brings it back', async (t) => {
  t.after(() => {
    clearAllInteractions();
    _resetFleetPanelControllerForTests();
  });

  const renderer = await mountPanel();
  await openComposer(renderer);
  await compose(renderer);
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });
  await act(async () => { one(renderer, 'fleet-submit').props.onClick(); });

  // The release took the draft off the table: the rollout card takes over.
  await waitFor(() => getFleetDraftSnapshot().releasedAt !== null);
  assert.equal(getFleetDraftSnapshot().hasContent, true);

  // An edit is a new draft, so it comes back for the conversation to show.
  applyFleetDraftPatch({ goal: 'Upgrade nginx to 1.26' });
  assert.equal(getFleetDraftSnapshot().releasedAt, null);
});

