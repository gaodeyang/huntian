import test from 'node:test';
import assert from 'node:assert/strict';

import {
  SURFACE_BUDGET,
  buildSurfaceMessages,
  checkSurfaceBudget,
  validateSurface,
} from './a2uiSurface';

const good = {
  components: [
    { id: 'root', component: 'Column', children: ['t', 'f', 'b'] },
    { id: 't', component: 'Text', text: { '@path': '/title' } },
    { id: 'f', component: 'TextField', label: 'Port', value: { '@path': '/port' } },
    { id: 'btext', component: 'Text', text: 'Apply' },
    { id: 'b', component: 'Button', child: 'btext', action: { event: { name: 'apply' } } },
  ],
  dataModel: { title: 'Demo', port: 8080 },
};

test('the official processor accepts a well-formed surface', () => {
  assert.deepEqual(buildSurfaceMessages('s1', good).map(m => Object.keys(m)), [['version', 'createSurface'], ['version', 'updateComponents']]);
  const create = buildSurfaceMessages('s1', good)[0].createSurface as Record<string, unknown>;
  assert.equal(create.sendDataModel, true);
  assert.deepEqual(create.dataModel, good.dataModel);
  assert.deepEqual(validateSurface('s1', good), []);
});

test('budget limits refuse cheaply before the processor runs', () => {
  assert.deepEqual(checkSurfaceBudget({ components: [] }), ['components must be a non-empty array.']);
  assert.deepEqual(checkSurfaceBudget({}), ['components must be a non-empty array.']);
  assert.match(
    checkSurfaceBudget({ components: Array.from({ length: SURFACE_BUDGET.maxComponents + 1 }, (_, i) => ({ id: `t${i}`, component: 'Text', text: 'x' })) }).join(),
    /exceeds 40/,
  );
  assert.match(
    checkSurfaceBudget({ components: [{ id: 't', component: 'Text', text: 'x'.repeat(SURFACE_BUDGET.maxStringChars + 1) }] }).join(),
    /exceeds 4000 characters/,
  );
});

test('official strict validation plus structural checks reject bad surfaces', () => {
  const unknown = validateSurface('s2', { components: [{ id: 'a', component: 'iframe', src: 'x' }] });
  assert.match(unknown.map(e => e.message).join(), /Unknown component type 'iframe'/);
  const missingId = validateSurface('s2b', { components: [{ component: 'Text', text: 'x' }] });
  assert.match(missingId.map(e => e.message).join(), /missing an 'id'/);
  const noAction = validateSurface('s4', { components: [
    { id: 't', component: 'Text', text: 'hi' },
  ] });
  assert.match(noAction.map(e => e.message).join(), /at least one Button/);
  const dangling = validateSurface('s5', { components: [
    { id: 'root', component: 'Column', children: ['ghost'] },
    { id: 'btext', component: 'Text', text: 'Go' },
    { id: 'b', component: 'Button', child: 'btext', action: { event: { name: 'go' } } },
  ] });
  assert.match(dangling.map(e => e.message).join(), /unknown child "ghost"/);
});
