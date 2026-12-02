import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import { STORAGE_KEY_FLEET_TOPOLOGY } from '../../infrastructure/config/storageKeys';
import {
  _resetFleetTopologyStoreForTests,
  clearTopologyPositions,
  fleetTopologyStorageKey,
  getFleetTopologySnapshot,
  pruneTopologyPositions,
  releaseTopologyPositions,
  releaseTopologyPositionsInScope,
  setFleetTopologyScope,
  setTopologyClusterCollapsed,
  setTopologyGroupCollapsed,
  setTopologyNodePosition,
  setTopologyNodePositions,
  setTopologyViewport,
  subscribeFleetTopology,
} from './fleetTopologyStore';

const KEY = fleetTopologyStorageKey(null);

let storage: Map<string, string>;
let hadLocalStorage: boolean;
let originalLocalStorage: unknown;

beforeEach(() => {
  hadLocalStorage = 'localStorage' in globalThis;
  originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  storage = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => { storage.clear(); },
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  };
  _resetFleetTopologyStoreForTests();
});

afterEach(() => {
  _resetFleetTopologyStoreForTests();
  if (hadLocalStorage) {
    (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
});

const persisted = () => JSON.parse(storage.get(KEY) ?? 'null');

test('an untouched store reports the same empty snapshot every time', () => {
  const first = getFleetTopologySnapshot();
  const second = getFleetTopologySnapshot();

  assert.strictEqual(first, second);
  assert.deepEqual(first, {
    positions: {},
    collapsedGroups: [],
    collapsedClusters: [],
    viewport: null,
  });
  assert.equal(storage.has(KEY), false);
});

test('saving a coordinate changes the snapshot reference and notifies subscribers', () => {
  const before = getFleetTopologySnapshot();
  let notifications = 0;
  const unsubscribe = subscribeFleetTopology(() => { notifications += 1; });

  setTopologyNodePosition('host:web-01', { x: 12, y: 34 });

  const after = getFleetTopologySnapshot();
  assert.notStrictEqual(after, before);
  assert.deepEqual(after.positions, { 'host:web-01': { x: 12, y: 34 } });
  assert.equal(notifications, 1);
  assert.deepEqual(persisted().positions, { 'host:web-01': { x: 12, y: 34 } });

  unsubscribe();
});

test('writing the same coordinate again leaves the snapshot reference alone', () => {
  setTopologyNodePosition('host:web-01', { x: 12, y: 34 });
  const before = getFleetTopologySnapshot();
  let notifications = 0;
  const unsubscribe = subscribeFleetTopology(() => { notifications += 1; });

  setTopologyNodePositions({ 'host:web-01': { x: 12, y: 34 } });

  // A drag that ends where it began must not re-render the canvas.
  assert.strictEqual(getFleetTopologySnapshot(), before);
  assert.equal(notifications, 0);

  unsubscribe();
});

test('an unsubscribed listener stops being notified', () => {
  let notifications = 0;
  const unsubscribe = subscribeFleetTopology(() => { notifications += 1; });

  setTopologyNodePosition('host:a', { x: 1, y: 1 });
  unsubscribe();
  setTopologyNodePosition('host:b', { x: 2, y: 2 });

  assert.equal(notifications, 1);
});

test('a non-finite coordinate is dropped instead of persisted', () => {
  setTopologyNodePositions({
    'host:good': { x: 1, y: 2 },
    'host:nan': { x: Number.NaN, y: 2 },
    'host:infinity': { x: 1, y: Number.POSITIVE_INFINITY },
  });

  assert.deepEqual(Object.keys(getFleetTopologySnapshot().positions), ['host:good']);
});

test('pruning forgets nodes the topology no longer has', () => {
  setTopologyNodePositions({
    'host:kept': { x: 1, y: 1 },
    'host:deleted': { x: 2, y: 2 },
    'group:gone': { x: 3, y: 3 },
  });

  const changed = pruneTopologyPositions(['host:kept', 'host:new']);

  assert.equal(changed, true);
  assert.deepEqual(Object.keys(getFleetTopologySnapshot().positions), ['host:kept']);
  assert.deepEqual(Object.keys(persisted().positions), ['host:kept']);
});

test('pruning an empty vault clears every saved coordinate', () => {
  setTopologyNodePosition('host:a', { x: 1, y: 1 });

  assert.equal(pruneTopologyPositions([]), true);
  assert.deepEqual(getFleetTopologySnapshot().positions, {});
});

test('pruning reports false and writes nothing when no node is stale', () => {
  setTopologyNodePosition('host:a', { x: 1, y: 1 });
  const before = getFleetTopologySnapshot();
  const written = storage.get(KEY);

  assert.equal(pruneTopologyPositions(['host:a']), false);
  assert.strictEqual(getFleetTopologySnapshot(), before);
  assert.equal(storage.get(KEY), written);
});

test('releasing forgets only the nodes it is given, so a re-homed machine is laid out afresh', () => {
  setTopologyNodePositions({
    'host:moved': { x: 1, y: 1 },
    'host:stayed': { x: 2, y: 2 },
  });

  const changed = releaseTopologyPositions(['host:moved']);

  assert.equal(changed, true);
  assert.deepEqual(Object.keys(getFleetTopologySnapshot().positions), ['host:stayed']);
  assert.deepEqual(Object.keys(persisted().positions), ['host:stayed']);
});

test('releasing keeps collapse state and the viewport', () => {
  setTopologyNodePosition('host:a', { x: 1, y: 1 });
  setTopologyGroupCollapsed('prod', true);
  setTopologyViewport({ x: 10, y: 20, zoom: 1.5 });

  releaseTopologyPositions(['host:a']);

  const after = getFleetTopologySnapshot();
  assert.deepEqual(after.positions, {});
  assert.deepEqual(after.collapsedGroups, ['prod']);
  assert.deepEqual(after.viewport, { x: 10, y: 20, zoom: 1.5 });
});

test('releasing reports false and writes nothing when no node was placed by hand', () => {
  setTopologyNodePosition('host:a', { x: 1, y: 1 });
  const before = getFleetTopologySnapshot();
  const written = storage.get(KEY);

  assert.equal(releaseTopologyPositions(['host:never-placed']), false);
  assert.strictEqual(getFleetTopologySnapshot(), before);
  assert.equal(storage.get(KEY), written);
});

test('resetting the layout keeps collapse state and the viewport', () => {
  setTopologyNodePosition('host:a', { x: 1, y: 1 });
  setTopologyGroupCollapsed('prod', true);
  setTopologyViewport({ x: 10, y: 20, zoom: 1.5 });
  const before = getFleetTopologySnapshot();

  clearTopologyPositions();

  const after = getFleetTopologySnapshot();
  assert.notStrictEqual(after, before);
  assert.deepEqual(after.positions, {});
  assert.deepEqual(after.collapsedGroups, ['prod']);
  assert.deepEqual(after.viewport, { x: 10, y: 20, zoom: 1.5 });
});

test('resetting an already automatic layout is a no-op', () => {
  const before = getFleetTopologySnapshot();

  clearTopologyPositions();

  assert.strictEqual(getFleetTopologySnapshot(), before);
  assert.equal(storage.has(KEY), false);
});

test('collapsing and expanding a group round-trips', () => {
  setTopologyGroupCollapsed('prod', true);
  setTopologyGroupCollapsed('prod/web', true);
  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, ['prod', 'prod/web']);

  // Setting the same state again must not churn the reference.
  const before = getFleetTopologySnapshot();
  setTopologyGroupCollapsed('prod', true);
  assert.strictEqual(getFleetTopologySnapshot(), before);

  setTopologyGroupCollapsed('prod', false);
  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, ['prod/web']);
});

test('collapsing and expanding a cluster round-trips', () => {
  // A cluster is a box inside a group, so it folds its own way.
  setTopologyClusterCollapsed('c1', true);
  setTopologyClusterCollapsed('c2', true);
  assert.deepEqual(getFleetTopologySnapshot().collapsedClusters, ['c1', 'c2']);

  const before = getFleetTopologySnapshot();
  setTopologyClusterCollapsed('c1', true);
  assert.strictEqual(getFleetTopologySnapshot(), before);

  setTopologyClusterCollapsed('c1', false);
  assert.deepEqual(getFleetTopologySnapshot().collapsedClusters, ['c2']);
});

test('a viewport that cannot be rendered is rejected', () => {
  setTopologyViewport({ x: 0, y: 0, zoom: 0 });
  assert.equal(getFleetTopologySnapshot().viewport, null);

  setTopologyViewport({ x: 0, y: 0, zoom: Number.NaN });
  assert.equal(getFleetTopologySnapshot().viewport, null);

  setTopologyViewport({ x: 5, y: 6, zoom: 0.75 });
  assert.deepEqual(getFleetTopologySnapshot().viewport, { x: 5, y: 6, zoom: 0.75 });
});

test('coordinates survive a reload from storage', () => {
  setTopologyNodePositions({ 'host:a': { x: 1, y: 2 }, 'host:b': { x: 3, y: 4 } });
  setTopologyGroupCollapsed('prod', true);
  setTopologyViewport({ x: 5, y: 6, zoom: 2 });

  // A fresh renderer: drop the in-memory cache and read the blob back.
  _resetFleetTopologyStoreForTests();

  assert.deepEqual(getFleetTopologySnapshot(), {
    positions: { 'host:a': { x: 1, y: 2 }, 'host:b': { x: 3, y: 4 } },
    collapsedGroups: ['prod'],
    collapsedClusters: [],
    viewport: { x: 5, y: 6, zoom: 2 },
  });
});

test('a corrupted blob is dropped rather than carried into the canvas', () => {
  storage.set(KEY, 'not json at all');
  _resetFleetTopologyStoreForTests();
  assert.deepEqual(getFleetTopologySnapshot().positions, {});

  storage.set(KEY, '[1,2,3]');
  _resetFleetTopologyStoreForTests();
  assert.deepEqual(getFleetTopologySnapshot().positions, {});

  // A NaN coordinate would put a node somewhere it cannot be dragged back from.
  storage.set(KEY, '{"positions":{"host:a":{"x":null,"y":1},"host:b":{"x":2,"y":3}}}');
  _resetFleetTopologyStoreForTests();
  assert.deepEqual(getFleetTopologySnapshot().positions, { 'host:b': { x: 2, y: 3 } });
});

test('the store still works in memory when localStorage is unavailable', () => {
  delete (globalThis as { localStorage?: unknown }).localStorage;
  _resetFleetTopologyStoreForTests();

  setTopologyNodePosition('host:a', { x: 7, y: 8 });

  assert.deepEqual(getFleetTopologySnapshot().positions, { 'host:a': { x: 7, y: 8 } });
});

test('each scope keeps its own picture', () => {
  setFleetTopologyScope('prod');
  setTopologyNodePosition('host:web-01', { x: 1, y: 1 });
  setTopologyGroupCollapsed('prod/web', true);

  setFleetTopologyScope('staging');
  assert.deepEqual(getFleetTopologySnapshot().positions, {});
  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, []);
  setTopologyNodePosition('host:stage-01', { x: 9, y: 9 });

  setFleetTopologyScope('prod');
  assert.deepEqual(getFleetTopologySnapshot().positions, { 'host:web-01': { x: 1, y: 1 } });
  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, ['prod/web']);
});

test('switching scope notifies the subscribers of the new picture', () => {
  let notifications = 0;
  const unsubscribe = subscribeFleetTopology(() => { notifications += 1; });

  setFleetTopologyScope('prod');
  setFleetTopologyScope('prod');

  assert.equal(notifications, 1);
  unsubscribe();
});

test('a scope inherits the picture the unscoped fleet drew, once', () => {
  // The pre-scope fleet kept one blob for the whole canvas.
  storage.set(STORAGE_KEY_FLEET_TOPOLOGY, JSON.stringify({
    positions: { 'host:web-01': { x: 4, y: 5 } },
    collapsedGroups: ['prod/web'],
    viewport: { x: 1, y: 2, zoom: 1.5 },
  }));

  setFleetTopologyScope('prod');
  assert.deepEqual(getFleetTopologySnapshot().positions, { 'host:web-01': { x: 4, y: 5 } });
  assert.deepEqual(getFleetTopologySnapshot().collapsedGroups, ['prod/web']);

  // The scope owns its picture now: clearing it must not bring the old one back.
  clearTopologyPositions();
  setFleetTopologyScope('staging');
  setFleetTopologyScope('prod');
  assert.deepEqual(getFleetTopologySnapshot().positions, {});
});

test('releasing in another scope leaves the one being looked at alone', () => {
  setFleetTopologyScope('prod');
  setTopologyNodePosition('host:moved', { x: 1, y: 1 });
  setFleetTopologyScope('staging');
  setTopologyNodePosition('host:stage-01', { x: 2, y: 2 });

  const changed = releaseTopologyPositionsInScope('prod', ['host:moved']);

  assert.equal(changed, true);
  assert.deepEqual(getFleetTopologySnapshot().positions, { 'host:stage-01': { x: 2, y: 2 } });
  setFleetTopologyScope('prod');
  assert.deepEqual(getFleetTopologySnapshot().positions, {});
});
