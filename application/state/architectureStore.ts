/**
 * The architecture declarations the operator keeps.
 *
 * A declaration is a document, not vault data: it holds no credentials, it
 * changes nothing about a machine, and nothing authorizes an action because of
 * it. What it does is say what each machine is for — and that is worth
 * keeping between sessions, so it lives in the app's own storage rather than
 * in the vault's encrypted one.
 *
 * The store is a module-level singleton read through `useSyncExternalStore`,
 * the same shape the fleet's other view state uses: a stable snapshot, a
 * subscription set, and writes that publish.
 */

import { useSyncExternalStore } from 'react';

import type { ArchitectureDeclaration } from '../../domain/models/architecture';
import { STORAGE_KEY_ARCHITECTURES } from '../../infrastructure/config/storageKeys';
import { localStorageAdapter } from '../../infrastructure/persistence/localStorageAdapter';

let declarations: ArchitectureDeclaration[] = [];
let loaded = false;
const listeners = new Set<() => void>();

/** Checked per call, not once at import, so tests can install a fake late. */
const hasLocalStorage = (): boolean => typeof globalThis.localStorage !== 'undefined';

/**
 * A stored declaration is untrusted input: it may have been written by an
 * older build or edited by hand. A declaration that cannot be read is dropped
 * rather than carried into the fleet, where a broken unit would take the
 * whole resolution down with it.
 */
function sanitizeDeclaration(raw: unknown): ArchitectureDeclaration | null {
  if (!raw || typeof raw !== 'object') return null;
  const source = raw as Partial<ArchitectureDeclaration>;
  if (typeof source.id !== 'string' || !source.id) return null;
  if (typeof source.name !== 'string') return null;
  if (!Array.isArray(source.units)) return null;
  const units = source.units.filter(unit => (
    unit
    && typeof unit === 'object'
    && typeof (unit as { id?: unknown }).id === 'string'
    && typeof (unit as { name?: unknown }).name === 'string'
    && Array.isArray((unit as { assets?: unknown }).assets)
  ));
  return {
    id: source.id,
    name: source.name,
    version: typeof source.version === 'number' ? source.version : 1,
    updatedAt: typeof source.updatedAt === 'number' ? source.updatedAt : 0,
    units: units as ArchitectureDeclaration['units'],
  };
}

function load(): ArchitectureDeclaration[] {
  if (loaded) return declarations;
  loaded = true;
  if (!hasLocalStorage()) return declarations;
  const raw = localStorageAdapter.read<unknown>(STORAGE_KEY_ARCHITECTURES);
  if (!Array.isArray(raw)) return declarations;
  declarations = raw
    .map(sanitizeDeclaration)
    .filter((entry): entry is ArchitectureDeclaration => entry !== null);
  return declarations;
}

function publish(next: ArchitectureDeclaration[]): void {
  declarations = next;
  if (hasLocalStorage()) {
    localStorageAdapter.write(STORAGE_KEY_ARCHITECTURES, declarations);
  }
  for (const listener of listeners) listener();
}

/** Every declaration the operator keeps, newest first. */
export function getArchitectures(): ArchitectureDeclaration[] {
  return load();
}

export function subscribeArchitectures(listener: () => void): () => void {
  load();
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function useArchitectures(): ArchitectureDeclaration[] {
  return useSyncExternalStore(
    subscribeArchitectures,
    getArchitectures,
    getArchitectures,
  );
}

/**
 * Keeps a declaration, under its own id.
 *
 * Saving a declaration that already exists replaces it in place, so the
 * operator's list keeps its order rather than growing a second copy of the
 * same architecture.
 */
export function saveArchitecture(declaration: ArchitectureDeclaration): void {
  const current = load();
  const index = current.findIndex(entry => entry.id === declaration.id);
  const next = index >= 0
    ? current.map((entry, position) => (position === index ? declaration : entry))
    : [declaration, ...current];
  publish(next);
}

/** Forgets a declaration. Nothing else refers to it. */
export function deleteArchitecture(id: string): void {
  const current = load();
  const next = current.filter(entry => entry.id !== id);
  if (next.length === current.length) return;
  publish(next);
}

/**
 * Keeps a declaration, bumping its version.
 *
 * The version is the document's own, and the caller does not decide it: an
 * edited document becomes a new version of the same declaration rather than a
 * second declaration beside it. The panel and the conversation both write
 * through here, so the two cannot disagree about which one is newer.
 */
export function saveArchitectureDocument(declaration: ArchitectureDeclaration): ArchitectureDeclaration {
  const previous = load().find(entry => entry.id === declaration.id);
  const saved: ArchitectureDeclaration = {
    ...declaration,
    version: previous ? previous.version + 1 : 1,
    updatedAt: Date.now(),
  };
  saveArchitecture(saved);
  return saved;
}

/**
 * The declaration waiting to be opened in the panel.
 *
 * The panel shows one declaration at a time. When the conversation writes one,
 * the panel has to open it — but a document the operator is typing into is
 * theirs until they save it, so the request is only a request: the panel
 * decides whether the editor is free.
 */
let openRequest: { id: string; at: number } | null = null;
const openListeners = new Set<() => void>();

export function requestArchitectureOpen(id: string): void {
  openRequest = { id, at: Date.now() };
  for (const listener of openListeners) listener();
}

export function getArchitectureOpenRequest(): { id: string; at: number } | null {
  return openRequest;
}

export function subscribeArchitectureOpen(listener: () => void): () => void {
  openListeners.add(listener);
  return () => {
    openListeners.delete(listener);
  };
}

export function useArchitectureOpenRequest(): { id: string; at: number } | null {
  return useSyncExternalStore(
    subscribeArchitectureOpen,
    getArchitectureOpenRequest,
    getArchitectureOpenRequest,
  );
}

/** Drops the cached list; tests install a fresh storage fake per case. */
export function _resetArchitectureStoreForTests(): void {
  listeners.clear();
  declarations = [];
  loaded = false;
  openRequest = null;
  openListeners.clear();
}
