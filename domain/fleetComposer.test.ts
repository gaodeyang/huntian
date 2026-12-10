import test from 'node:test';
import assert from 'node:assert/strict';

import {
  applyFleetComposerPatch,
  composerDraftSelector,
  type FleetComposerDraft,
} from './fleetComposer';
import { newFleetStepDraft, type FleetStepDraft } from './fleetPipeline';

function draft(overrides: Partial<FleetComposerDraft> = {}): FleetComposerDraft {
  return {
    goal: 'Upgrade nginx',
    targetKind: 'group',
    groupPath: '',
    clusterId: '',
    tagAll: '',
    tagAny: '',
    pickedHostIds: [],
    excludedHostIds: [],
    steps: [],
    ...overrides,
  };
}

test('a draft with a group names that group', () => {
  const selector = composerDraftSelector(draft({ groupPath: 'prod/web' }));
  assert.deepEqual(selector, { kind: 'group', groupPath: 'prod/web' });
});

test('a draft with nothing picked names nothing', () => {
  assert.equal(composerDraftSelector(draft()), null);
  assert.equal(composerDraftSelector(draft({ groupPath: '   ' })), null);
});

test('the tags are read as free text: commas separate them, repeats count once', () => {
  const selector = composerDraftSelector(draft({
    targetKind: 'tags',
    tagAll: 'edge, db ,edge',
  }));
  assert.deepEqual(selector, { kind: 'tags', all: ['edge', 'db'] });
});

test('an excluded machine is subtracted from the rule, not a second target', () => {
  const selector = composerDraftSelector(draft({
    groupPath: 'prod/web',
    excludedHostIds: ['h3'],
  }));
  assert.deepEqual(selector, {
    kind: 'minus',
    base: { kind: 'group', groupPath: 'prod/web' },
    exceptHostIds: ['h3'],
  });
});

test('a patch changes only what it names', () => {
  const before = draft({ goal: 'Upgrade nginx', groupPath: 'prod/web' });
  const after = applyFleetComposerPatch(before, { goal: 'Rotate the CA' });
  assert.equal(after.goal, 'Rotate the CA');
  assert.equal(after.groupPath, 'prod/web');
  assert.deepEqual(after.steps, []);
});

test('a patch that names no steps leaves them alone', () => {
  const step = newFleetStepDraft({ id: 's1', title: 'Stop nginx' });
  const after = applyFleetComposerPatch(draft({ steps: [step] }), { goal: 'x' });
  assert.deepEqual(after.steps, [step]);
});

test('the steps can be given as a list or as an updater', () => {
  const step = newFleetStepDraft({ id: 's1', title: 'Stop nginx' });
  const other = newFleetStepDraft({ id: 's2', title: 'Upgrade nginx' });

  const listed = applyFleetComposerPatch(draft({ steps: [step] }), { steps: [other] });
  assert.deepEqual(listed.steps, [other]);

  const updated = applyFleetComposerPatch(draft({ steps: [step] }), {
    steps: (current) => [...current, other],
  });
  assert.deepEqual(updated.steps, [step, other]);
});

test('a patch never mutates the draft it was given', () => {
  const before = draft({ steps: [newFleetStepDraft({ id: 's1' })] });
  const snapshot: FleetStepDraft[] = before.steps;
  applyFleetComposerPatch(before, { steps: (current) => [...current, newFleetStepDraft({ id: 's2' })] });
  assert.equal(before.steps, snapshot);
  assert.equal(before.steps.length, 1);
});
