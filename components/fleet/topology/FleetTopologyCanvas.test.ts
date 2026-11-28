/**
 * The canvas cannot be mounted under `node:test`: it imports React Flow's
 * stylesheet, which the tsx loader refuses, and React Flow needs real DOM
 * measurements to draw anything. So the behaviour lives in the pure mapper
 * (`toFlowGraph.test.ts`) and the node components (`topologyNodes.test.tsx`),
 * and what is checked here is the handful of invariants that are easy to break
 * by accident and expensive to notice in the running app.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const canvas = readFileSync(new URL('./FleetTopologyCanvas.tsx', import.meta.url), 'utf8');
const panel = readFileSync(new URL('../FleetPanel.tsx', import.meta.url), 'utf8');

test('the node type table is module scope, so nodes are not remounted every render', () => {
  // A fresh `nodeTypes` object identity makes React Flow treat every node type
  // as new and tear down and rebuild every node on each render.
  assert.match(canvas, /^const NODE_TYPES: NodeTypes = \{/m);
  assert.match(canvas, /nodeTypes=\{NODE_TYPES\}/);
});

test('the canvas holds no door into the vault', () => {
  // Repositioning a node writes coordinates to the topology store and nothing
  // else. Changing which group a machine belongs to is a different door, with a
  // confirmation on it, and it does not live in this component. Matched as call
  // sites so the doc comment above may still name the door it is not.
  for (const forbidden of [
    /moveHosts?ToGroup\s*\(/,
    /onUpdateHosts\s*[?(]/,
    /onUpdateCustomGroups\s*[?(]/,
    /updateHosts\s*\(/,
  ]) {
    assert.doesNotMatch(canvas, forbidden);
  }
  assert.match(canvas, /setTopologyNodePositions\(/);
});

test('the React Flow attribution stays on screen', () => {
  // Hiding it requires a subscription the project does not have.
  assert.doesNotMatch(canvas, /hideAttribution:\s*true/);
});

test('the canvas ships its own stylesheet inside the lazy chunk', () => {
  assert.match(canvas, /import '@xyflow\/react\/dist\/style\.css';/);
});

test('the fleet panel lazy-loads the canvas rather than dragging ELK into the shell', () => {
  assert.match(panel, /lazy\(\(\) => import\('\.\/topology\/FleetTopologyCanvas'\)\)/);
  assert.match(panel, /<Suspense/);
  assert.match(panel, /<LazyLoadBoundary/);
});
