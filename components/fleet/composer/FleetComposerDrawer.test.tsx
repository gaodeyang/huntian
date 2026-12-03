import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../../application/i18n/I18nProvider';
import { newFleetStepDraft, type FleetStepDraft } from '../../../domain/fleetPipeline';
import {
  FleetComposerDrawer,
  type FleetComposerDraft,
  type FleetComposerMember,
  type FleetComposerPatch,
} from './FleetComposerDrawer';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

/** One step of the release, as the composer holds it. */
const step = (overrides: Partial<FleetStepDraft> = {}): FleetStepDraft =>
  newFleetStepDraft({
    id: 's1',
    title: 'Upgrade nginx',
    command: 'apt-get install -y nginx',
    ...overrides,
  });

const DRAFT: FleetComposerDraft = {
  goal: 'Upgrade nginx',
  targetKind: 'group',
  groupPath: 'prod/web',
  clusterId: '',
  tagAll: '',
  tagAny: '',
  pickedHostIds: [],
  excludedHostIds: [],
  steps: [step()],
};

const MEMBERS: FleetComposerMember[] = [
  { hostId: 'h1', label: 'web-01', hostname: '10.0.0.1' },
  { hostId: 'h2', label: 'web-02', hostname: '10.0.0.2' },
  { hostId: 'h3', label: 'web-03', hostname: '10.0.0.3' },
];

interface Counter { count: number }

/** A patch with its steps resolved, so the harness can compare them. */
interface ResolvedPatch extends Partial<Omit<FleetComposerDraft, 'steps'>> {
  steps?: FleetStepDraft[];
}

interface Harness {
  renderer: ReactTestRenderer;
  changes: ResolvedPatch[];
  closed: Counter;
  submitted: Counter;
}

/**
 * The drawer is controlled: it owns no draft state, the panel does. The
 * harness therefore keeps the draft and applies the patches, so the drawer
 * behaves the way it does in the panel rather than standing still.
 *
 * The patch may say "the steps become this" as a function of the steps the
 * drawer last saw, so the harness resolves it against the newest steps rather
 * than the ones it rendered — the same merge the panel does.
 */
function ControlledDrawer({
  initial,
  onChange,
  ...rest
}: {
  initial: FleetComposerDraft;
  onChange: (patch: ResolvedPatch) => void;
} & Omit<React.ComponentProps<typeof FleetComposerDrawer>, 'draft' | 'onChange'>) {
  const [draft, setDraft] = React.useState(initial);
  const latest = React.useRef(initial);
  return (
    <FleetComposerDrawer
      draft={draft}
      onChange={(patch: FleetComposerPatch) => {
        const { steps, ...rest2 } = patch;
        const resolved = steps
          ? (typeof steps === 'function' ? steps(latest.current.steps) : steps)
          : undefined;
        const next = { ...latest.current, ...rest2, ...(resolved ? { steps: resolved } : {}) };
        latest.current = next;
        onChange(resolved ? { ...rest2, steps: resolved } : rest2);
        setDraft(next);
      }}
      {...rest}
    />
  );
}

async function mount(overrides: Partial<React.ComponentProps<typeof FleetComposerDrawer>> = {}): Promise<Harness> {
  const { draft: initialDraft, ...rest } = overrides;
  const changes: ResolvedPatch[] = [];
  const closed: Counter = { count: 0 };
  const submitted: Counter = { count: 0 };
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <ControlledDrawer
          initial={initialDraft ?? DRAFT}
          onChange={patch => changes.push(patch)}
          groups={['prod/web', 'prod/db']}
          clusters={[
            { clusterId: 'c1', name: 'web-core', groupPath: 'prod/web', memberCount: 2 },
          ]}
          tags={['edge', 'gpu']}
          members={MEMBERS}
          preview={{ ok: false, errors: ['A goal is required.'] }}
          submitting={false}
          submitLabel="Send the draft"
          error={null}
          onSubmit={() => { submitted.count += 1; }}
          onClose={() => { closed.count += 1; }}
          width={420}
          onWidthChange={() => {}}
          {...rest}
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

async function openSteps(renderer: ReactTestRenderer): Promise<void> {
  await act(async () => { one(renderer, 'fleet-drawer-tab-step').props.onClick(); });
}

test('the drawer opens on the target tab and the tabs switch', async () => {
  const { renderer } = await mount();

  assert.equal(one(renderer, 'fleet-drawer-tab-target').props['aria-pressed'], true);
  assert.ok(byId(renderer, 'fleet-goal'));
  // The pipeline lives on the step tab, so it is not on screen yet.
  assert.equal(all(renderer, 'fleet-step').length, 0);

  await openSteps(renderer);
  assert.equal(one(renderer, 'fleet-drawer-tab-step').props['aria-pressed'], true);
  assert.equal(all(renderer, 'fleet-step').length, 1);
  assert.equal(byId(renderer, 'fleet-goal'), undefined);

  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });
  assert.ok(one(renderer, 'fleet-submit'));
  assert.equal(all(renderer, 'fleet-step').length, 0);
});

test('the target tab lists the groups and clears the canaries when the target moves', async () => {
  const { renderer, changes } = await mount({
    draft: { ...DRAFT, steps: [step({ canaryHostIds: ['h1'] })] },
  });

  const options = byId(renderer, 'fleet-target-group')
    .findAll(node => node.type === 'option', { deep: true })
    .map(option => option.props.value);
  assert.deepEqual(options, ['', 'prod/web', 'prod/db']);

  await act(async () => {
    byId(renderer, 'fleet-target-group').props.onChange({ target: { value: 'prod/db' } });
  });
  // A canary from the old target would be a machine the new target does not hold,
  // and an excluded machine may not be in the new target at all.
  assert.deepEqual(changes[0], {
    groupPath: 'prod/db',
    excludedHostIds: [],
    steps: [step({ canaryHostIds: [] })],
  });
});

test('the four kinds of target each bring their own field', async () => {
  const { renderer } = await mount();

  // A group is the default, so it starts on the group select.
  assert.ok(byId(renderer, 'fleet-target-group'));
  assert.equal(byId(renderer, 'fleet-target-cluster'), undefined);

  await act(async () => { one(renderer, 'fleet-target-kind-cluster').props.onClick(); });
  assert.ok(byId(renderer, 'fleet-target-cluster'));
  assert.equal(byId(renderer, 'fleet-target-group'), undefined);

  await act(async () => { one(renderer, 'fleet-target-kind-tags').props.onClick(); });
  assert.ok(byId(renderer, 'fleet-target-tags-all'));
  assert.ok(byId(renderer, 'fleet-target-tags-any'));
  assert.equal(byId(renderer, 'fleet-target-cluster'), undefined);

  await act(async () => { one(renderer, 'fleet-target-kind-hosts').props.onClick(); });
  assert.equal(byId(renderer, 'fleet-target-tags-all'), undefined);
  assert.ok(one(renderer, 'fleet-target-hosts-hint'));
});

test('switching the kind drops the fields that belonged to the old one', async () => {
  const { renderer, changes } = await mount();

  await act(async () => { one(renderer, 'fleet-target-kind-cluster').props.onClick(); });

  // The cluster is a different rule from the group, so the group answer and
  // everything derived from it is dropped rather than kept as a stale answer.
  assert.deepEqual(changes[0], {
    targetKind: 'cluster',
    groupPath: '',
    clusterId: '',
    tagAll: '',
    tagAny: '',
    pickedHostIds: [],
    excludedHostIds: [],
    steps: [step()],
  });
});

test('the cluster target names the cluster and the group that owns it', async () => {
  const { renderer } = await mount({ draft: { ...DRAFT, targetKind: 'cluster' } });

  const options = byId(renderer, 'fleet-target-cluster')
    .findAll(node => node.type === 'option', { deep: true })
    .map(option => option.props.value);
  assert.deepEqual(options, ['', 'c1']);
  const label = byId(renderer, 'fleet-target-cluster')
    .findAll(node => node.type === 'option', { deep: true })[1]
    .children.join('');
  assert.match(label, /web-core/);
  assert.match(label, /prod\/web/);
});

test('a tag the fleet knows can be clicked instead of typed', async () => {
  const { renderer, changes } = await mount({ draft: { ...DRAFT, targetKind: 'tags' } });

  const suggestions = all(renderer, 'fleet-target-tag-suggestions')[0]
    .findAll(node => node.type === 'button', { deep: true });
  assert.equal(suggestions.length, 2);

  await act(async () => { suggestions[0].props.onClick(); });
  assert.deepEqual(changes[0], { tagAll: 'edge', excludedHostIds: [], steps: [step()] });
});

test('a machine can be taken out of the rule without changing the rule', async () => {
  const { renderer, changes } = await mount();

  const boxes = all(renderer, 'fleet-target-exclude');
  assert.equal(boxes.length, 3);

  await act(async () => { boxes[0].props.onChange(); });
  // The machine leaves the release, so it cannot stay the canary of a step.
  assert.deepEqual(changes[0], { excludedHostIds: ['h1'], steps: [step()] });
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
    preview: { ok: true, lines: ['1. Upgrade nginx — 3 host(s)'], errors: [] },
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-preview').length, 1);
  assert.equal(one(renderer, 'fleet-submit').props.disabled, false);

  await act(async () => { one(renderer, 'fleet-submit').props.onClick(); });
  assert.equal(submitted.count, 1);
});

test('a release that refused to start is shown next to the preview', async () => {
  const { renderer } = await mount({
    preview: { ok: true, lines: ['1. Upgrade nginx — 3 host(s)'], errors: [] },
    error: 'The panel already holds a release.',
  });
  await act(async () => { one(renderer, 'fleet-drawer-tab-preview').props.onClick(); });

  assert.equal(all(renderer, 'fleet-rollout-error').length, 1);
});

test('a send in flight cannot be sent again', async () => {
  const { renderer } = await mount({
    preview: { ok: true, lines: ['1. Upgrade nginx — 3 host(s)'], errors: [] },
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
    draft: { ...DRAFT, steps: [step({ strategy: 'all' })] },
  });
  await openSteps(renderer);

  assert.equal(one(renderer, 'fleet-step-batch-size').props.disabled, true);
  assert.equal(one(renderer, 'fleet-step-gate').props.disabled, true);
  assert.equal(all(renderer, 'fleet-all-hint').length, 1);
  const boxes = all(renderer, 'fleet-canary')
    .flatMap(node => node.findAll(child => child.type === 'input'));
  assert.equal(boxes.length, 3);
  assert.ok(boxes.every(box => box.props.disabled === true));
});

test('a command gate asks for the command it will run', async () => {
  const { renderer } = await mount({
    draft: { ...DRAFT, steps: [step({ gateKind: 'command' })] },
  });
  await openSteps(renderer);

  assert.ok(one(renderer, 'fleet-step-gate-command'));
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
