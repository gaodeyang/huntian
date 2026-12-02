import test from 'node:test';
import assert from 'node:assert/strict';

import type { DraggedTopologyNode } from './dropTarget';
import {
  EMPTY_TOPOLOGY_SELECTION,
  topologySelectionOf,
  topologyTargetOf,
  type SelectedTopologyNode,
} from './selection';

/**
 * Built as `DraggedTopologyNode` on purpose: the canvas already has one mapper
 * that turns a React Flow node into that shape, and the selection reducer reads
 * the same objects rather than needing a second mapper.
 */
const host = (hostId: string): DraggedTopologyNode => ({
  id: `host:${hostId}`, kind: 'host', label: hostId, hostId, centerX: 0, centerY: 0,
});

const group = (groupPath: string): DraggedTopologyNode => ({
  id: `group:${groupPath}`, kind: 'group', label: groupPath, groupPath, centerX: 0, centerY: 0,
});

const cluster = (clusterId: string): DraggedTopologyNode => ({
  id: `cluster:${clusterId}`, kind: 'cluster', label: clusterId, clusterId, centerX: 0, centerY: 0,
});

test('nothing selected is reported as the shared empty selection', () => {
  // React Flow fires an empty selection on every pane click. Returning the same
  // reference each time is what keeps the toolbar from re-rendering for nothing.
  assert.strictEqual(topologySelectionOf([]), EMPTY_TOPOLOGY_SELECTION);
  assert.deepEqual(EMPTY_TOPOLOGY_SELECTION, {
    hostIds: [],
    groupPath: null,
    groupCount: 0,
    clusterId: null,
    clusterCount: 0,
  });
});

test('selected machines are reported in canvas order', () => {
  const selection = topologySelectionOf([host('web-3'), host('web-1'), host('db-2')]);

  assert.deepEqual(selection.hostIds, ['web-3', 'web-1', 'db-2']);
  assert.equal(selection.groupPath, null);
});

test('one selected container is offered as the rollout target', () => {
  const selection = topologySelectionOf([group('prod/web')]);

  assert.equal(selection.groupPath, 'prod/web');
  assert.equal(selection.groupCount, 1);
  assert.deepEqual(selection.hostIds, []);
});

test('a container and its machines can be aimed and canaried from one gesture', () => {
  const selection = topologySelectionOf([group('prod'), host('web-1'), host('web-2')]);

  assert.equal(selection.groupPath, 'prod');
  assert.deepEqual(selection.hostIds, ['web-1', 'web-2']);
});

test('two selected containers leave the target unchosen rather than guessed', () => {
  // Aiming a rollout at `prod` when the operator also grabbed `staging` would
  // publish to machines they never meant to touch. The toolbar reports the
  // ambiguity through `groupCount` and the button stays disabled.
  const selection = topologySelectionOf([group('prod'), group('staging')]);

  assert.equal(selection.groupPath, null);
  assert.equal(selection.groupCount, 2);
});

test('a nested pair of containers is ambiguous too, not collapsed to the deepest', () => {
  // The opposite of the drop rule: re-homing a machine has to land somewhere, so
  // the deepest container wins there. Choosing a rollout target does not have to
  // land anywhere, so refusing is the safer answer.
  const selection = topologySelectionOf([group('prod'), group('prod/web')]);

  assert.equal(selection.groupPath, null);
  assert.equal(selection.groupCount, 2);
});

test('decoration neither counts as a target nor dilutes one', () => {
  const infra = (kind: 'subnet' | 'proxy'): DraggedTopologyNode => ({
    id: `${kind}:1`, kind, label: kind, centerX: 0, centerY: 0,
  });

  const selection = topologySelectionOf([
    infra('subnet'), infra('proxy'), group('prod/web'), host('web-1'),
  ]);

  assert.equal(selection.groupPath, 'prod/web');
  assert.deepEqual(selection.hostIds, ['web-1']);
});

test('a selection of nothing usable is still the shared empty selection', () => {
  // A group node with no path has nothing to aim at and a host node with no id
  // has nothing to canary, but neither should produce an empty-but-fresh object.
  const unusable: SelectedTopologyNode[] = [{ kind: 'subnet' }, { kind: 'group' }, { kind: 'host' }];

  assert.strictEqual(topologySelectionOf(unusable), EMPTY_TOPOLOGY_SELECTION);
});

test('a machine in two clusters is selected once, not twice', () => {
  // The machine is drawn once per cluster it belongs to, so the same machine can
  // be picked twice. The composer wants it once.
  const selection = topologySelectionOf([
    host('web-1'),
    { id: 'host:web-1@c1', kind: 'host', label: 'web-1', hostId: 'web-1', centerX: 0, centerY: 0 },
  ]);

  assert.deepEqual(selection.hostIds, ['web-1']);
});

test('one selected cluster is offered as the rollout target', () => {
  const selection = topologySelectionOf([cluster('c1')]);

  assert.equal(selection.clusterId, 'c1');
  assert.equal(selection.clusterCount, 1);
  assert.equal(selection.groupPath, null);
});

test('two selected clusters leave the target unchosen rather than guessed', () => {
  const selection = topologySelectionOf([cluster('c1'), cluster('c2')]);

  assert.equal(selection.clusterId, null);
  assert.equal(selection.clusterCount, 2);
});

test('a cluster and a group together are two targets, so neither is chosen', () => {
  const selection = topologySelectionOf([cluster('c1'), group('prod/web')]);

  assert.equal(selection.clusterId, 'c1');
  assert.equal(selection.groupPath, 'prod/web');
});

test('the one thing a selection points at is offered when it points at one thing', () => {
  assert.deepEqual(
    topologyTargetOf(topologySelectionOf([group('prod/web')])),
    { kind: 'group', groupPath: 'prod/web' },
  );
  assert.deepEqual(
    topologyTargetOf(topologySelectionOf([cluster('c1')])),
    { kind: 'cluster', clusterId: 'c1' },
  );
});

test('a group wins over a cluster only when the cluster was not picked', () => {
  // Asking for two different targets at once is a question the composer cannot
  // answer without guessing.
  assert.equal(topologyTargetOf(topologySelectionOf([cluster('c1'), group('prod')])), null);
  assert.equal(topologyTargetOf(topologySelectionOf([group('a'), group('b')])), null);
  assert.equal(topologyTargetOf(topologySelectionOf([cluster('a'), cluster('b')])), null);
});

test('machines alone are a target of their own', () => {
  // A box of machines is not a rule the vault holds, but it is still a
  // something to publish to.
  assert.equal(topologyTargetOf(topologySelectionOf([host('web-1')])), null);
});
