import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../../application/i18n/I18nProvider';
import { newFleetStepDraft, type FleetStepDraft } from '../../../domain/fleetPipeline';
import FleetPipelineEditor, { type FleetStepsChange } from './FleetPipelineEditor';
import type { FleetComposerMember } from './FleetComposerDrawer';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const MEMBERS: FleetComposerMember[] = [
  { hostId: 'h1', label: 'web-01', hostname: '10.0.0.1' },
  { hostId: 'h2', label: 'web-02', hostname: '10.0.0.2' },
];

const step = (overrides: Partial<FleetStepDraft> = {}): FleetStepDraft =>
  newFleetStepDraft({ id: 's1', title: 'Stop nginx', command: 'systemctl stop nginx', ...overrides });

/**
 * The editor is controlled: the steps belong to whoever composes the release.
 * The harness keeps them and applies what the editor asks for, so the editor
 * behaves the way it does in the drawer rather than standing still.
 *
 * The editor may ask for a change as a function of the steps it last saw, so
 * the harness resolves it against the newest steps — the same merge the panel
 * does, and the reason two edits in one tick do not lose each other.
 */
function ControlledEditor({
  initial,
  onChange,
  ...rest
}: {
  initial: FleetStepDraft[];
  onChange: (steps: FleetStepDraft[]) => void;
} & Omit<React.ComponentProps<typeof FleetPipelineEditor>, 'steps' | 'onChange'>) {
  const [steps, setSteps] = React.useState(initial);
  const latest = React.useRef(initial);
  return (
    <FleetPipelineEditor
      steps={steps}
      onChange={(next: FleetStepsChange) => {
        const resolved = typeof next === 'function' ? next(latest.current) : next;
        latest.current = resolved;
        onChange(resolved);
        setSteps(resolved);
      }}
      {...rest}
    />
  );
}

async function mount(
  initial: FleetStepDraft[] = [step()],
): Promise<{ renderer: ReactTestRenderer; changes: FleetStepDraft[][] }> {
  const changes: FleetStepDraft[][] = [];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <ControlledEditor initial={initial} onChange={next => changes.push(next)} members={MEMBERS} />
      </I18nProvider>,
    );
  });
  return { renderer, changes };
}

function all(renderer: ReactTestRenderer, testId: string) {
  return renderer.root.findAll(node => node.props['data-testid'] === testId, { deep: true });
}

function one(renderer: ReactTestRenderer, testId: string) {
  return all(renderer, testId)[0];
}

test('a step shows its name, its kind and its command', async () => {
  const { renderer } = await mount();

  assert.equal(all(renderer, 'fleet-step').length, 1);
  assert.equal(all(renderer, 'fleet-step-body').length, 1);
  assert.equal(one(renderer, 'fleet-step-title').props.value, 'Stop nginx');
  assert.equal(one(renderer, 'fleet-step-kind').props.value, 'command');
  assert.equal(one(renderer, 'fleet-step-command').props.value, 'systemctl stop nginx');
});

test('editing a step changes that step and nothing else', async () => {
  const { renderer, changes } = await mount([step(), step({ id: 's2', title: 'Upgrade' })]);

  await act(async () => {
    one(renderer, 'fleet-step-command').props.onChange({ target: { value: 'nginx -s reload' } });
  });

  assert.equal(changes.length, 1);
  assert.equal(changes[0][0].command, 'nginx -s reload');
  assert.equal(changes[0][1].command, 'systemctl stop nginx');
});

test('a file step asks for both paths instead of a command', async () => {
  const { renderer, changes } = await mount([step({ kind: 'upload' })]);

  assert.equal(all(renderer, 'fleet-step-command').length, 0);
  assert.equal(one(renderer, 'fleet-step-local').props.value, '');
  assert.equal(one(renderer, 'fleet-step-remote').props.value, '');

  await act(async () => {
    one(renderer, 'fleet-step-remote').props.onChange({
      target: { value: '/etc/nginx/nginx.conf' },
    });
  });
  assert.equal(changes[0][0].upload.remotePath, '/etc/nginx/nginx.conf');
  // The other path is kept: it is the other half of the same transfer.
  assert.equal(changes[0][0].upload.localPath, '');
});

test('adding a step appends it and opens it', async () => {
  const { renderer, changes } = await mount();

  await act(async () => { one(renderer, 'fleet-step-add').props.onClick(); });

  assert.equal(changes.length, 1);
  assert.equal(changes[0].length, 2);
  assert.equal(all(renderer, 'fleet-step').length, 2);
  // The step that was just added is the one being worked on.
  assert.equal(all(renderer, 'fleet-step-body').length, 2);
});

test('removing a step takes the waits that named it with it', async () => {
  const { renderer, changes } = await mount([
    step(),
    step({ id: 's2', title: 'Upgrade', dependsOn: ['s1'] }),
  ]);

  await act(async () => { all(renderer, 'fleet-step-remove')[0].props.onClick(); });

  assert.equal(changes[0].length, 1);
  assert.equal(changes[0][0].id, 's2');
  // A wait on a step that is no longer there is a wait on nothing.
  assert.deepEqual(changes[0][0].dependsOn, []);
});

test('each step carries its own cadence', async () => {
  const { renderer, changes } = await mount([
    step({ strategy: 'all' }),
    step({ id: 's2', title: 'Upgrade', strategy: 'batch', batchSize: 2 }),
  ]);

  const strategies = all(renderer, 'fleet-step-strategy');
  assert.equal(strategies[0].props.value, 'all');
  assert.equal(strategies[1].props.value, 'batch');
  // The single-batch step has nothing for a batch size to act on.
  assert.equal(strategies[0].props.disabled, undefined);
  assert.equal(all(renderer, 'fleet-step-batch-size')[0].props.disabled, true);
  assert.equal(all(renderer, 'fleet-step-batch-size')[1].props.disabled, false);

  await act(async () => {
    all(renderer, 'fleet-step-on-failure')[1].props.onChange({ target: { value: 'continue' } });
  });
  assert.equal(changes[0][0].onFailure, 'pause');
  assert.equal(changes[0][1].onFailure, 'continue');
});

test('a canary is picked from the machines the release is aimed at', async () => {
  const { renderer, changes } = await mount();

  const boxes = all(renderer, 'fleet-canary')
    .flatMap(node => node.findAll(child => child.type === 'input'));
  assert.equal(boxes.length, 2);

  await act(async () => { boxes[0].props.onChange(); });
  assert.deepEqual(changes[0][0].canaryHostIds, ['h1']);
});

test('a step says which steps it waits for', async () => {
  const { renderer, changes } = await mount([
    step(),
    step({ id: 's2', title: 'Upgrade' }),
  ]);

  // The second step waits for the first one; the first cannot wait for itself.
  const dependencies = all(renderer, 'fleet-step-dependency');
  assert.equal(dependencies.length, 2);

  await act(async () => { dependencies[1].props.onChange(); });
  assert.deepEqual(changes[0][1].dependsOn, ['s1']);
  assert.deepEqual(changes[0][0].dependsOn, []);
});

test('a long pipeline starts collapsed', async () => {
  const { renderer } = await mount([
    step(),
    step({ id: 's2' }),
    step({ id: 's3' }),
    step({ id: 's4' }),
  ]);

  assert.equal(all(renderer, 'fleet-step').length, 4);
  assert.equal(all(renderer, 'fleet-step-body').length, 0);

  await act(async () => { all(renderer, 'fleet-step-toggle')[0].props.onClick(); });
  assert.equal(all(renderer, 'fleet-step-body').length, 1);
});

test('a short pipeline starts open', async () => {
  const { renderer } = await mount([step(), step({ id: 's2' })]);

  assert.equal(all(renderer, 'fleet-step-body').length, 2);
});

test('two fields of the same step edited at once both land', async () => {
  const { renderer, changes } = await mount([step({ kind: 'upload' })]);

  // Both paths belong to the same transfer, so neither may be lost when they
  // are typed one after the other.
  await act(async () => {
    one(renderer, 'fleet-step-local').props.onChange({ target: { value: '/tmp/nginx.conf' } });
    one(renderer, 'fleet-step-remote').props.onChange({
      target: { value: '/etc/nginx/nginx.conf' },
    });
  });

  assert.equal(changes[changes.length - 1][0].upload.localPath, '/tmp/nginx.conf');
  assert.equal(changes[changes.length - 1][0].upload.remotePath, '/etc/nginx/nginx.conf');
});

test('two canaries ticked at once both stay', async () => {
  const { renderer, changes } = await mount();

  const boxes = all(renderer, 'fleet-canary')
    .flatMap(node => node.findAll(child => child.type === 'input'));
  await act(async () => {
    boxes[0].props.onChange();
    boxes[1].props.onChange();
  });

  assert.deepEqual(changes[changes.length - 1][0].canaryHostIds, ['h1', 'h2']);
});

test('the drag carries the step, and the card is what a drop lands on', async () => {
  const { renderer } = await mount([step(), step({ id: 's2' })]);

  // The card names the step, so a drop over it knows what it is dropping on.
  const cards = all(renderer, 'fleet-step');
  assert.equal(cards[0].props['data-fleet-step-id'], 's1');
  assert.equal(cards[1].props['data-fleet-step-id'], 's2');

  // The handle is the drag source, and it carries the id with the drag.
  const handle = one(renderer, 'fleet-step-drag');
  assert.equal(handle.props.draggable, true);
  assert.equal(handle.props['data-fleet-step-id'], undefined);

  const setData: [string, string][] = [];
  const sourceNode = { addEventListener: () => {}, removeEventListener: () => {} };
  await act(async () => {
    handle.props.onDragStart({
      dataTransfer: {
        effectAllowed: 'move',
        setData: (type: string, value: string) => { setData.push([type, value]); },
      },
      currentTarget: sourceNode,
    });
  });
  assert.deepEqual(setData, [['fleet-step-id', 's1']]);
});

// --- the restore pair -------------------------------------------------------------

/** The rollback option of the failure policy — it needs a restore command. */
function rollbackOption(renderer: ReactTestRenderer) {
  return renderer.root.findAll(
    node => node.type === 'option' && node.props.value === 'rollback',
    { deep: true },
  )[0];
}

test('a step can carry a backup and a restore command', async () => {
  const { renderer, changes } = await mount();

  await act(async () => {
    one(renderer, 'fleet-step-backup').props.onChange({ target: { value: 'cp a a.bak' } });
    one(renderer, 'fleet-step-restore').props.onChange({ target: { value: 'cp a.bak a' } });
  });

  const latest = changes[changes.length - 1][0];
  assert.equal(latest.restore?.backupCommand, 'cp a a.bak');
  assert.equal(latest.restore?.restoreCommand, 'cp a.bak a');
});

test('rolling back is only offered when there is something to roll back with', async () => {
  const { renderer } = await mount();
  assert.equal(rollbackOption(renderer).props.disabled, true);

  const { renderer: withRestore } = await mount([step({
    restore: { backupCommand: 'cp a a.bak', restoreCommand: 'cp a.bak a', autoRestore: true },
  })]);
  assert.equal(rollbackOption(withRestore).props.disabled, false);
});

test('switching the automatic restore off stops the rollback it was backing', async () => {
  const { renderer, changes } = await mount([step({
    onFailure: 'rollback',
    restore: { backupCommand: 'cp a a.bak', restoreCommand: 'cp a.bak a', autoRestore: true },
  })]);

  await act(async () => {
    one(renderer, 'fleet-step-auto-restore').props.onChange({ target: { checked: false } });
  });

  const latest = changes[changes.length - 1][0];
  assert.equal(latest.restore?.autoRestore, false);
  // A rollback with nothing to roll back with is a plan the composer refuses.
  assert.equal(latest.onFailure, 'pause');
  // The command stays visible, but it will not run on its own.
  assert.equal(one(renderer, 'fleet-step-restore').props.disabled, true);
});
