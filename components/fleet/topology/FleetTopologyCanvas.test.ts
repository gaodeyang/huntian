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
  // confirmation on it, and it does not live in this component: the canvas can
  // only report the gesture upward. Matched as call sites so the doc comment
  // above may still name the door it is not.
  for (const forbidden of [
    /moveHosts?ToGroup\s*\(/,
    /onUpdateHosts\s*[?(]/,
    /onUpdateCustomGroups\s*[?(]/,
    /updateHosts\s*\(/,
    /dispatchVaultHostGroupMove/,
    /useVaultGroupDragHandlers/,
    /ConfirmDialog/,
  ]) {
    assert.doesNotMatch(canvas, forbidden);
  }
  assert.match(canvas, /setTopologyNodePositions\(/);
});

test('every drag ends in exactly one of the two outcomes', () => {
  // `resolveNodeDrag` is a discriminated union, so handling one branch cannot
  // quietly do the other's work as well. Tidying the picture writes coordinates
  // and stops; re-homing reports the plan and puts the drawing back.
  assert.match(canvas, /resolveNodeDrag\(\{/);
  assert.match(canvas, /canMoveHosts: Boolean\(onPlanGroupMove\)/);
  assert.match(canvas, /if \(outcome\.kind === 'repositioned'\) \{/);
  assert.match(canvas, /setTopologyNodePositions\(outcome\.positions\);/);
  assert.match(canvas, /onPlanGroupMove\?\.\(outcome\.move\);/);
});

test('the panel asks before it writes, and writes through the vault door', () => {
  // Two separate guarantees: the drop is never applied silently, and the panel
  // never spreads a host object itself -- `dispatchVaultHostGroupMove` prefers
  // the batch mutator, which is the one that keeps managed-source semantics.
  assert.match(panel, /<ConfirmDialog/);
  assert.match(panel, /dispatchVaultHostGroupMove\(\{/);
  assert.match(panel, /canMoveHosts \? \{ onPlanGroupMove: setPendingMove \}/);
});

test('a confirmed move lets go of the hand placement it invalidates', () => {
  // A saved coordinate is relative to the container the node sat in, so keeping
  // it across a re-homing would seat the machine at a stale offset inside its
  // new group and stretch that container around it.
  assert.match(panel, /const nodeIds = move\.hostIds\.map\(topologyHostId\);/);
  assert.match(panel, /releaseTopologyPositions\(nodeIds\);/);
});

test('the selection is read from the canvas and never written back into it', () => {
  // The highlight and the box-selection belong to React Flow. Pushing a
  // selection into `toFlowGraph` would drop it every time the graph is replaced
  // wholesale, which is what a rollout status change does mid-gesture.
  assert.match(canvas, /onSelectionChange=\{onSelectionChange\}/);
  assert.match(canvas, /topologySelectionOf\(nodes\.map\(draggedOf\)\)/);
  assert.doesNotMatch(canvas, /selectedHostIds/);
});

test('the toolbar hands the selection up rather than aiming a rollout itself', () => {
  // The topology feeds the composer the panel already has; it is not a second
  // way to start a rollout, so nothing that builds or submits a plan may appear
  // in this file.
  for (const forbidden of [
    /submitFleetRolloutDraft/,
    /buildFleetRolloutPlan/,
    /planStore/,
    /canaryHostIds/,
  ]) {
    assert.doesNotMatch(canvas, forbidden);
  }
  assert.match(canvas, /onUseSelectionAsTarget\(target\)/);
  assert.match(canvas, /onUseSelectionAsTarget\(\{ kind: 'hosts', hostIds: selection\.hostIds \}\)/);
  assert.match(canvas, /onUseSelectionAsCanaries\(selection\.hostIds\)/);
  assert.match(panel, /onUseSelectionAsTarget=\{applySelectionAsTarget\}/);
  assert.match(panel, /onUseSelectionAsCanaries=\{applySelectionAsCanaries\}/);
});

test('the toolbar will not choose between two selected containers', () => {
  // `topologyTargetOf` returns nothing unless exactly one container is
  // selected, and the button is keyed off that: guessing between `prod` and
  // `prod/web`, or between a group and a cluster, would aim a rollout at
  // machines nobody picked.
  assert.match(canvas, /const target = topologyTargetOf\(selection\);/);
  assert.match(canvas, /disabled=\{!target\}/);
});

test('what a selection means is decided by the panel, not the canvas', () => {
  // Retargeting clears the canaries picked for the old target, the same as the
  // group list does; and a canary only exists in the batched strategy, so
  // applying one switches to it instead of writing state nothing reads.
  assert.match(panel, /const applySelectionAsTarget = useCallback\(\(target: TopologyTarget\) => \{/);
  // The canary lives on the step, not on the draft, so retargeting clears the
  // canary of every step along with the machines taken back out.
  assert.match(
    panel,
    /const cleared = \{ excludedHostIds: \[\], steps: \(current: FleetStepDraft\[\]\) => withoutFleetCanaries\(current\) \};/,
  );
  assert.match(panel, /targetKind: 'group',\s*groupPath: target\.groupPath,\s*\.\.\.cleared/);
  assert.match(panel, /targetKind: 'cluster',\s*clusterId: target\.clusterId,\s*\.\.\.cleared/);
  assert.match(panel, /strategy: 'batch' as const, canaryHostIds: hostIds/);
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
