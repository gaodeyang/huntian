import assert from 'node:assert/strict';
import test from 'node:test';

import {
  parseArchitectureDocument,
  serializeArchitectureDocument,
} from './architectureDocument';

const DOCUMENT = `
name: Production
units:
  - id: web
    name: Web business
    environment: prod
    notes: the front tier
    assets:
      - assetKey: web-01
        role: web
        requirements:
          - kind: software
            name: nginx
            version: "1.25"
          - kind: service
            name: nginx
            state: running
          - kind: port
            port: 443
            protocol: tcp
          - kind: config
            path: /etc/nginx/nginx.conf
            source:
              kind: inline
              content: |
                server {}
`;

test('a document becomes a declaration', () => {
  const result = parseArchitectureDocument(DOCUMENT, { id: 'arch-1', now: 100 });
  assert.equal(result.ok, true);
  if (!result.ok) return;
  const { declaration } = result;
  assert.equal(declaration.id, 'arch-1');
  assert.equal(declaration.name, 'Production');
  assert.equal(declaration.units.length, 1);
  const unit = declaration.units[0];
  assert.equal(unit.id, 'web');
  assert.equal(unit.environment, 'prod');
  assert.equal(unit.notes, 'the front tier');
  assert.equal(unit.assets.length, 1);
  assert.equal(unit.assets[0].assetKey, 'web-01');
  assert.equal(unit.assets[0].requirements.length, 4);
  assert.deepEqual(unit.assets[0].requirements[0], {
    kind: 'software',
    name: 'nginx',
    version: '1.25',
  });
  assert.deepEqual(unit.assets[0].requirements[3], {
    kind: 'config',
    path: '/etc/nginx/nginx.conf',
    source: { kind: 'inline', content: 'server {}\n' },
  });
});

test('an unknown field is an error rather than a silent drop', () => {
  const result = parseArchitectureDocument(`
name: Production
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: web
        requirements: []
        requirments: []
`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors.length, 1);
  assert.match(result.errors[0].path, /requirments$/);
});

test('a missing required field is reported with its path', () => {
  const result = parseArchitectureDocument(`
name: Production
units:
  - id: web
    environment: prod
    assets: []
`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors.length, 1);
  assert.equal(result.errors[0].path, 'units[0].name');
  assert.equal(result.errors[0].message, 'is required');
});

test('a broken requirement is reported by its index', () => {
  const result = parseArchitectureDocument(`
name: Production
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: web
        requirements:
          - kind: port
            port: 99999
`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors[0].path, 'units[0].assets[0].requirements[0].port');
});

test('an unknown requirement kind is reported', () => {
  const result = parseArchitectureDocument(`
name: Production
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: web
        requirements:
          - kind: firewall
            name: nginx
`);
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.match(result.errors[0].message, /must be one of/);
});

test('malformed yaml is reported instead of thrown', () => {
  const result = parseArchitectureDocument('name: [unclosed\n');
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.ok(result.errors.length > 0);
});

test('a document without a name is refused', () => {
  const result = parseArchitectureDocument('units: []');
  assert.equal(result.ok, false);
  if (result.ok) return;
  assert.equal(result.errors[0].path, 'document.name');
});

test('a declaration survives the round trip through a document', () => {
  const parsed = parseArchitectureDocument(DOCUMENT, { id: 'arch-1', now: 100 });
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  const text = serializeArchitectureDocument(parsed.declaration);
  const again = parseArchitectureDocument(text, { id: 'arch-1', now: 100 });
  assert.equal(again.ok, true);
  if (!again.ok) return;
  assert.deepEqual(again.declaration.units, parsed.declaration.units);
});
