/**
 * The declarations the operator keeps.
 *
 * A declaration is a document, not vault data, so it lives in the app's own
 * storage. What matters here is that a declaration survives a reload, that
 * saving the same one twice keeps one copy, and that a stored declaration that
 * cannot be read is dropped rather than carried into the fleet.
 */

import test, { afterEach, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

import {
  _resetArchitectureStoreForTests,
  deleteArchitecture,
  getArchitectures,
  getArchitectureOpenRequest,
  requestArchitectureOpen,
  saveArchitecture,
  saveArchitectureDocument,
  subscribeArchitectureOpen,
  subscribeArchitectures,
} from './architectureStore';
import { STORAGE_KEY_ARCHITECTURES } from '../../infrastructure/config/storageKeys';
import type { ArchitectureDeclaration } from '../../domain/models/architecture';

let storage: Map<string, string>;
let hadLocalStorage: boolean;
let originalLocalStorage: unknown;

function installStorage(): void {
  storage = new Map<string, string>();
  (globalThis as { localStorage?: unknown }).localStorage = {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => { storage.set(key, value); },
    removeItem: (key: string) => { storage.delete(key); },
    clear: () => { storage.clear(); },
    key: (index: number) => [...storage.keys()][index] ?? null,
    get length() { return storage.size; },
  };
}

function declaration(id: string, name: string): ArchitectureDeclaration {
  return {
    id,
    name,
    version: 1,
    updatedAt: 1000,
    units: [
      {
        id: 'web',
        name: 'Web',
        environment: 'prod',
        assets: [
          {
            assetKey: 'web-01',
            role: 'Frontend',
            requirements: [{ kind: 'software', name: 'nginx', version: '1.25' }],
          },
        ],
      },
    ],
  };
}

beforeEach(() => {
  hadLocalStorage = 'localStorage' in globalThis;
  originalLocalStorage = (globalThis as { localStorage?: unknown }).localStorage;
  installStorage();
  _resetArchitectureStoreForTests();
});

afterEach(() => {
  if (hadLocalStorage) {
    (globalThis as { localStorage?: unknown }).localStorage = originalLocalStorage;
  } else {
    delete (globalThis as { localStorage?: unknown }).localStorage;
  }
  _resetArchitectureStoreForTests();
});

test('a saved declaration survives a reload', () => {
  saveArchitecture(declaration('arch-1', 'Web tier'));
  // The next reader is a fresh module state reading the same storage.
  _resetArchitectureStoreForTests();

  const stored = getArchitectures();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].id, 'arch-1');
  assert.equal(stored[0].name, 'Web tier');
  assert.equal(stored[0].units[0].assets[0].requirements[0].kind, 'software');
});

test('saving the same declaration again replaces it rather than duplicating it', () => {
  saveArchitecture(declaration('arch-1', 'Web tier'));
  saveArchitecture({ ...declaration('arch-1', 'Web tier renamed'), version: 2 });

  const stored = getArchitectures();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].name, 'Web tier renamed');
  assert.equal(stored[0].version, 2);
});

test('the newest declaration is the one the operator sees first', () => {
  saveArchitecture(declaration('arch-1', 'First'));
  saveArchitecture(declaration('arch-2', 'Second'));

  assert.deepEqual(getArchitectures().map(entry => entry.id), ['arch-2', 'arch-1']);
});

test('deleting a declaration forgets it and nothing else', () => {
  saveArchitecture(declaration('arch-1', 'First'));
  saveArchitecture(declaration('arch-2', 'Second'));
  deleteArchitecture('arch-1');

  assert.deepEqual(getArchitectures().map(entry => entry.id), ['arch-2']);
});

test('a stored declaration that cannot be read is dropped', () => {
  storage.set(
    STORAGE_KEY_ARCHITECTURES,
    JSON.stringify([
      { id: 'arch-1', name: 'Good', units: [] },
      // No id: there is no way to address it, so it cannot be edited or used.
      { name: 'Nameless', units: [] },
      // Not a declaration at all.
      'a string',
    ]),
  );
  _resetArchitectureStoreForTests();

  const stored = getArchitectures();
  assert.deepEqual(stored.map(entry => entry.id), ['arch-1']);
});

test('a unit that is not a unit is dropped, and the rest of the declaration is kept', () => {
  storage.set(
    STORAGE_KEY_ARCHITECTURES,
    JSON.stringify([
      {
        id: 'arch-1',
        name: 'Web tier',
        version: 3,
        updatedAt: 42,
        units: [
          { id: 'web', name: 'Web', environment: 'prod', assets: [] },
          { id: 'broken' },
        ],
      },
    ]),
  );
  _resetArchitectureStoreForTests();

  const stored = getArchitectures();
  assert.equal(stored.length, 1);
  assert.equal(stored[0].units.length, 1);
  assert.equal(stored[0].units[0].id, 'web');
  // The version and the timestamp survive: they are the operator's own.
  assert.equal(stored[0].version, 3);
  assert.equal(stored[0].updatedAt, 42);
});

test('a subscriber hears about a save and a delete', () => {
  let heard = 0;
  const unsubscribe = subscribeArchitectures(() => { heard += 1; });

  saveArchitecture(declaration('arch-1', 'First'));
  assert.equal(heard, 1);

  deleteArchitecture('arch-1');
  assert.equal(heard, 2);

  unsubscribe();
  saveArchitecture(declaration('arch-2', 'Second'));
  assert.equal(heard, 2);
});

test('keeping a document bumps its version rather than adding a second one', () => {
  const first = saveArchitectureDocument(declaration('arch-1', 'Web tier'));
  assert.equal(first.version, 1);

  const second = saveArchitectureDocument({ ...declaration('arch-1', 'Web tier'), version: 1 });
  assert.equal(second.version, 2);

  // One declaration, two versions of it.
  assert.equal(getArchitectures().length, 1);
  assert.equal(getArchitectures()[0].version, 2);
});

test('a request to open a declaration is heard by the panel', () => {
  let heard = 0;
  const unsubscribe = subscribeArchitectureOpen(() => { heard += 1; });

  requestArchitectureOpen('arch-1');
  assert.equal(heard, 1);
  assert.equal(getArchitectureOpenRequest()?.id, 'arch-1');

  unsubscribe();
  requestArchitectureOpen('arch-2');
  assert.equal(heard, 1);
});
