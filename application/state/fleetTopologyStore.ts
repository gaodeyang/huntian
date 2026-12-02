/**
 * Fleet topology view state: where an operator put each node, which group
 * containers are collapsed, and where the canvas was last looking.
 *
 * None of this is vault data. It never reaches `host.group` and the rollout
 * authorization path never reads it, so dragging a node across the canvas
 * changes a picture rather than a cluster. Membership changes go through
 * `moveHostToGroup`, which is a different door with a confirmation on it.
 *
 * The state is kept per top-level group: `prod`'s canvas and `staging`'s
 * canvas are two separate pictures, and a placement made in one is not
 * remembered in the other.
 */

import { useSyncExternalStore } from 'react';

import {
  topLevelGroupPath,
  scopeStorageKey,
  type FleetScope,
} from '../../domain/fleetScope';
import type { TopologyPosition } from '../../domain/fleetTopologyLayout';
import { STORAGE_KEY_FLEET_TOPOLOGY } from '../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';

export type TopologyViewport = { x: number; y: number; zoom: number };

export type FleetTopologySnapshot = {
  /** Manual coordinates keyed by topology node id. Absent means auto-layout. */
  positions: Readonly<Record<string, TopologyPosition>>;
  collapsedGroups: readonly string[];
  /** The clusters whose members are hidden. */
  collapsedClusters: readonly string[];
  viewport: TopologyViewport | null;
};

const EMPTY_SNAPSHOT: FleetTopologySnapshot = {
  positions: {},
  collapsedGroups: [],
  collapsedClusters: [],
  viewport: null,
};

let snapshot: FleetTopologySnapshot = EMPTY_SNAPSHOT;
let loaded = false;
let scope: FleetScope = null;
const listeners = new Set<() => void>();

/** Checked per call, not once at import, so tests can install a fake late. */
const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

function sanitizePosition(value: unknown): TopologyPosition | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y } = value as { x?: unknown; y?: unknown };
  if (typeof x !== 'number' || typeof y !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;
  return { x, y };
}

function sanitizeViewport(value: unknown): TopologyViewport | null {
  if (!value || typeof value !== 'object') return null;
  const { x, y, zoom } = value as { x?: unknown; y?: unknown; zoom?: unknown };
  if (typeof x !== 'number' || typeof y !== 'number' || typeof zoom !== 'number') return null;
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(zoom)) return null;
  if (zoom <= 0) return null;
  return { x, y, zoom };
}

/**
 * A stored blob is untrusted input: it may have been written by an older build
 * or edited by hand. Anything unusable is dropped rather than carried into the
 * canvas, where a NaN coordinate puts a node somewhere it cannot be dragged back
 * from. Returns null when nothing survived, so the shared empty snapshot stays
 * the stable reference `useSyncExternalStore` needs.
 */
function sanitizeSnapshot(raw: unknown): FleetTopologySnapshot | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as {
    positions?: unknown;
    collapsedGroups?: unknown;
    collapsedClusters?: unknown;
    viewport?: unknown;
  };

  const positions: Record<string, TopologyPosition> = {};
  if (source.positions && typeof source.positions === 'object') {
    for (const [nodeId, value] of Object.entries(source.positions)) {
      const position = sanitizePosition(value);
      if (position) positions[nodeId] = position;
    }
  }

  const collapsedGroups = Array.isArray(source.collapsedGroups)
    ? source.collapsedGroups.filter(
      (path): path is string => typeof path === 'string' && path.length > 0,
    )
    : [];

  const collapsedClusters = Array.isArray(source.collapsedClusters)
    ? source.collapsedClusters.filter(
      (id): id is string => typeof id === 'string' && id.length > 0,
    )
    : [];

  const viewport = sanitizeViewport(source.viewport);

  if (!Object.keys(positions).length && !collapsedGroups.length && !collapsedClusters.length && !viewport) {
    return null;
  }
  return { positions, collapsedGroups, collapsedClusters, viewport };
}

function load(): FleetTopologySnapshot {
  if (loaded) return snapshot;
  loaded = true;
  if (!hasLocalStorage()) return snapshot;
  snapshot = readScope(scope);
  return snapshot;
}

/** The storage slot a scope keeps its picture in. */
export function fleetTopologyStorageKey(target: FleetScope): string {
  return `${STORAGE_KEY_FLEET_TOPOLOGY}::${scopeStorageKey(target)}`;
}

/**
 * Copy the pre-scope picture into a scope the first time it is looked at.
 *
 * Before the fleet was scoped, one canvas held every group and one blob held
 * every hand placement. Those placements are still meaningful — the node ids
 * name the same machines and the same containers — so the first scope to be
 * opened inherits them instead of starting from an automatic layout. The copy
 * happens once: after that the scope owns its picture.
 */
function seedScope(target: FleetScope): void {
  if (!hasLocalStorage()) return;
  const key = fleetTopologyStorageKey(target);
  if (localStorageAdapter.readString(key) !== null) return;
  const legacy = localStorageAdapter.read(STORAGE_KEY_FLEET_TOPOLOGY);
  if (legacy === null) return;
  const sanitized = sanitizeSnapshot(legacy);
  if (!sanitized) return;
  localStorageAdapter.write(key, sanitized);
}

function readScope(target: FleetScope): FleetTopologySnapshot {
  seedScope(target);
  return sanitizeSnapshot(localStorageAdapter.read(fleetTopologyStorageKey(target))) ?? EMPTY_SNAPSHOT;
}

/**
 * Read one scope's picture without switching to it.
 *
 * Used to let go of a placement in a scope the operator is not looking at --
 * a machine that moved out of `prod` keeps a stale offset in `prod`'s picture
 * until `prod` is opened again, and that is exactly when it must not.
 */
export function releaseTopologyPositionsInScope(
  target: FleetScope,
  nodeIds: Iterable<string>,
): boolean {
  if (!hasLocalStorage()) return false;
  const key = fleetTopologyStorageKey(target);
  const current = sanitizeSnapshot(localStorageAdapter.read(key));
  if (!current) return false;
  const positions = { ...current.positions };
  let changed = false;
  for (const nodeId of nodeIds) {
    if (!Object.hasOwn(positions, nodeId)) continue;
    delete positions[nodeId];
    changed = true;
  }
  if (!changed) return false;
  localStorageAdapter.write(key, { ...current, positions });
  return true;
}

function publish(next: FleetTopologySnapshot): void {
  snapshot = next;
  if (hasLocalStorage()) {
    localStorageAdapter.write(fleetTopologyStorageKey(scope), next);
  }
  for (const listener of listeners) listener();
}

/**
 * Look at one scope's picture.
 *
 * The scope is the top-level group the operator is working in; `null` is the
 * aggregate view. Switching is a read, not a write: the other scopes' pictures
 * are left exactly as they were.
 */
export function setFleetTopologyScope(next: FleetScope): void {
  const normalized = next === null ? null : topLevelGroupPath(next);
  if (scope === normalized) return;
  scope = normalized;
  loaded = false;
  load();
  for (const listener of listeners) listener();
}

/** The scope the store is currently showing. */
export function getFleetTopologyScope(): FleetScope {
  return scope;
}

export function getFleetTopologySnapshot(): FleetTopologySnapshot {
  return load();
}

export function subscribeFleetTopology(listener: () => void): () => void {
  load();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useFleetTopology(): FleetTopologySnapshot {
  return useSyncExternalStore(
    subscribeFleetTopology,
    getFleetTopologySnapshot,
    getFleetTopologySnapshot,
  );
}

export function setTopologyNodePositions(
  entries: Readonly<Record<string, TopologyPosition | undefined>>,
): void {
  const current = load();
  const positions: Record<string, TopologyPosition> = { ...current.positions };
  let changed = false;
  for (const [nodeId, value] of Object.entries(entries)) {
    const position = sanitizePosition(value);
    if (!position) continue;
    const previous = positions[nodeId];
    if (previous && previous.x === position.x && previous.y === position.y) continue;
    positions[nodeId] = position;
    changed = true;
  }
  if (changed) publish({ ...current, positions });
}

export function setTopologyNodePosition(nodeId: string, position: TopologyPosition): void {
  setTopologyNodePositions({ [nodeId]: position });
}

/**
 * Drop coordinates for nodes the topology no longer has. This is what keeps the
 * stored blob bounded: a host deleted from the vault stops being remembered here
 * on the next visit to the fleet page, and an emptied vault clears it out.
 */
export function pruneTopologyPositions(liveNodeIds: Iterable<string>): boolean {
  const current = load();
  const live = liveNodeIds instanceof Set ? liveNodeIds : new Set(liveNodeIds);
  const stale = Object.keys(current.positions).filter((nodeId) => !live.has(nodeId));
  if (!stale.length) return false;
  const positions = { ...current.positions };
  for (const nodeId of stale) delete positions[nodeId];
  publish({ ...current, positions });
  return true;
}

/**
 * Forget the manual coordinates of particular nodes.
 *
 * A hand placement is stored relative to the container the node sat in, so once
 * a machine is re-homed the old offset means nothing in the new one: keeping it
 * would drop the node at an arbitrary spot and stretch the new container around
 * it. Releasing lets the next layout seat it with its new group.
 */
export function releaseTopologyPositions(nodeIds: Iterable<string>): boolean {
  const current = load();
  const positions = { ...current.positions };
  let changed = false;
  for (const nodeId of nodeIds) {
    if (!Object.hasOwn(positions, nodeId)) continue;
    delete positions[nodeId];
    changed = true;
  }
  if (changed) publish({ ...current, positions });
  return changed;
}

/** "Reset layout": forget every manual coordinate, keep collapse and viewport. */
export function clearTopologyPositions(): void {
  const current = load();
  if (!Object.keys(current.positions).length) return;
  publish({ ...current, positions: {} });
}

export function setTopologyGroupCollapsed(groupPath: string, collapsed: boolean): void {
  const current = load();
  if (current.collapsedGroups.includes(groupPath) === collapsed) return;
  publish({
    ...current,
    collapsedGroups: collapsed
      ? [...current.collapsedGroups, groupPath]
      : current.collapsedGroups.filter((path) => path !== groupPath),
  });
}

/** Collapse a cluster box: its members stop being drawn until it is opened. */
export function setTopologyClusterCollapsed(clusterId: string, collapsed: boolean): void {
  const current = load();
  if (current.collapsedClusters.includes(clusterId) === collapsed) return;
  publish({
    ...current,
    collapsedClusters: collapsed
      ? [...current.collapsedClusters, clusterId]
      : current.collapsedClusters.filter((id) => id !== clusterId),
  });
}

export function setTopologyViewport(viewport: TopologyViewport): void {
  const current = load();
  const previous = current.viewport;
  if (
    previous
    && previous.x === viewport.x
    && previous.y === viewport.y
    && previous.zoom === viewport.zoom
  ) return;
  const next = sanitizeViewport(viewport);
  if (!next) return;
  publish({ ...current, viewport: next });
}

/** Drops the cached snapshot; tests install a fresh storage fake per case. */
export function _resetFleetTopologyStoreForTests(): void {
  listeners.clear();
  snapshot = EMPTY_SNAPSHOT;
  loaded = false;
  scope = null;
}
