import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../../application/i18n/I18nProvider';
import {
  FleetComposerDrawer,
  type FleetComposerDraft,
  type FleetComposerMember,
} from './FleetComposerDrawer';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const DRAFT: FleetComposerDraft = {
  goal: 'Upgrade nginx',
  group: 'prod/web',
  command: 'apt-get install -y nginx',
  strategy: 'batch',
  batchSize: 2,
  canaryHostIds: [],
  gateKind: 'none',
  gateCommand: '',
  onFailure: 'pause',
};

const MEMBERS: FleetComposerMember[] = [
  { hostId: 'h1', label: 'web-01', hostname: '10.0.0.1' },
  { hostId: 'h2', label: 'web-02', hostname: '10.0.0.2' },
  { hostId: 'h3', label: 'web-03', hostname: '10.0.0.3' },
];

interface Counter { count: number }

interface Harness {
  renderer: ReactTestRenderer;
  changes: Partial<FleetComposerDraft>[];
  closed: Counter;
  submitted: Counter;
}

async function mount(overrides: Partial<React.ComponentProps<typeof FleetComposerDrawer>> = {}): Promise<Harness> {
  const changes: Partial<FleetComposerDraft>[] = [];
  const closed: Counter = { count: 0 };
  const submitted: Counter = { count: 0 };
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <FleetComposerDrawer
          draft={DRAFT}
          onChange={patch => changes.push(patch)}
          groups={['prod/web', 'prod/db']}
          members={MEMBERS}
          preview={{ ok: false, errors: ['A goal is required.'] }}
          submitting={false}
          handoffError={null}
          onSubmit={() => { submitted.count += 1; }}
          onClose={() => { closed.count += 1; }}
          width={420}
          onWidthChange={() => {}}
          {...overrides}
        />
      </I18nProvider>,
    );
  });
  return { renderer, changes, closed, submitted };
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

test('the drawer opens on the target tab and the tabs switch', async () => {
  const { renderer } = await mount();

  assert.equal(one(renderer, 'fleet-drawer-tab-target').props['aria-pressed'], true);
  assert.ok(byId(renderer, 'fleet-goal'));
  assert.equal(byId(renderer, 'fleet-command'), undefined);

  await act(async () => { one(renderer, 'fleet-drawer-tab-step').props.onClick(); });
  assert.equal(one(renderer, 'fleet-drawer-tab-step').props['aria-pressed'], true);
  assert.ok(byId(renderer, 'fleet-command'));
  assert.equal(byId(renderer, 'fleet-goal'), undefined);

  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });
  assert.ok(one(renderer, 'fleet-submit'));
  assert.equal(byId(renderer, 'fleet-command'), undefined);
});

test('the target tab lists the groups and clears the canaries when the target moves', async () => {
  const { renderer, changes } = await mount();

  const options = byId(renderer, 'fleet-target-group')
    .findAll(node => node.type === 'option', { deep: true })
    .map(option => option.props.value);
  assert.deepEqual(options, ['', 'prod/web', 'prod/db']);

  await act(async () => {
    byId(renderer, 'fleet-target-group').props.onChange({ target: { value: 'prod/db' } });
  });
  // A canary from the old target would be a machine the new target does not hold.
  assert.deepEqual(changes[0], { group: 'prod/db', canaryHostIds: [] });
});

test('the target tab shows the members of the chosen group', async () => {
  const { renderer } = await mount();

  const members = all(renderer, 'fleet-target-member').map(node => {
    const spans = node.findAll(child => child.type === 'span', { deep: true });
    return spans.map(span => span.children.join('')).join(' ');
  });
  assert.deepEqual(members, ['web-01 10.0.0.1', 'web-02 10.0.0.2', 'web-03 10.0.0.3']);
});

test('an unusable preview blocks the send and lists what is wrong', async () => {
  const { renderer } = await mount({
    preview: { ok: false, errors: ['A goal is required.', 'Pick a group.'] },
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  const errors = all(renderer, 'fleet-draft-errors');
  assert.equal(errors.length, 1);
  assert.equal(errors[0].findAll(node => node.type === 'li', { deep: true }).length, 2);
  // A disabled button is what stops the send; the renderer has no DOM to do it.
  assert.equal(one(renderer, 'fleet-submit').props.disabled, true);
});

test('a sound preview shows the summary and sends the draft', async () => {
  const { renderer, submitted } = await mount({
    preview: { ok: true, summary: '3 host(s), on failure: pause', errors: [] },
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-preview').length, 1);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, false);

  await act(async () => { one(renderer, 'fleet-submit').props.onClick(); });
  assert.equal(submitted.count, 1);
});

test('a handoff failure is shown next to the preview', async () => {
  const { renderer } = await mount({
    preview: { ok: true, summary: '3 host(s)', errors: [] },
    handoffError: 'a chat holds one plan at a time',
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-handoff-error').length, 1);
});

test('a send in flight cannot be sent again', async () => {
  const { renderer } = await mount({
    preview: { ok: true, summary: '3 host(s)', errors: [] },
    submitting: true,
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(one(renderer, 'fleet-submit').props.disabled, true);
});

test('the close button closes the drawer', async () => {
  const { renderer, closed } = await mount();

  await act(async () => { one(renderer, 'fleet-drawer-close').props.onClick(); });
  assert.equal(closed.count, 1);
});

test('"all at once" greys out the fields a single batch would ignore', async () => {
  const { renderer } = await mount({
    draft: { ...DRAFT, strategy: 'all' },
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-step').props.onClick(); });

  assert.equal(byId(renderer, 'fleet-batch-size').props.disabled, true);
  assert.equal(byId(renderer, 'fleet-gate').props.disabled, true);
  assert.equal(all(renderer, 'fleet-all-hint').length, 1);
  const boxes = all(renderer, 'fleet-canary')
    .flatMap(node => node.findAll(child => child.type === 'input'));
  assert.equal(boxes.length, 3);
  assert.ok(boxes.every(box => box.props.disabled === true));
});

test('a command gate asks for the command it will run', async () => {
  const { renderer } = await mount({
    draft: { ...DRAFT, gateKind: 'command' },
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-step').props.onClick(); });

  assert.ok(byId(renderer, 'fleet-gate-command'));
});

/** A window that records the listeners the resize handle registers. */
function fakeWindow(): {
  win: Window & typeof globalThis;
  dispatch: (type: string, event: unknown) => void;
} {
  const listeners = new Map<string, Set<(event: unknown) => void>>();
  const win = {
    addEventListener: (type: string, handler: (event: unknown) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(handler);
      listeners.set(type, set);
    },
    removeEventListener: (type: string, handler: (event: unknown) => void) => {
      listeners.get(type)?.delete(handler);
    },
  };
  return {
    win: win as unknown as Window & typeof globalThis,
    dispatch: (type, event) => {
      for (const handler of listeners.get(type) ?? []) handler(event);
    },
  };
}

test('the drawer can be resized within its bounds', async () => {
  const previousWindow = globalThis.window;
  const fake = fakeWindow();
  globalThis.window = fake.win;
  try {
    const widths: number[] = [];
    const { renderer } = await mount({
      width: 420,
      onWidthChange: (next: number) => { widths.push(next); },
    });

    await act(async () => {
      one(renderer, 'fleet-drawer-resize').props.onPointerDown({ clientX: 500 });
    });
    // Dragging the handle left widens the drawer.
    await act(async () => { fake.dispatch('pointermove', { clientX: 400 }); });
    assert.deepEqual(widths, [520]);

    // The handle stops at the widest the drawer may be.
    await act(async () => { fake.dispatch('pointermove', { clientX: 0 }); });
    assert.deepEqual(widths, [520, 720]);

    // And at the narrowest.
    await act(async () => { fake.dispatch('pointermove', { clientX: 2000 }); });
    assert.deepEqual(widths, [520, 720, 320]);
  } finally {
    globalThis.window = previousWindow;
  }
});
