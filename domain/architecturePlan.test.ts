import assert from 'node:assert/strict';
import test from 'node:test';

import {
  backfillArchitectureHostIds,
  resolveArchitecture,
  type ArchitectureHost,
} from './architecturePlan';
import type { ArchitectureDeclaration } from './models/architecture';

function host(
  id: string,
  label: string,
  hostname: string,
  group?: string,
): ArchitectureHost {
  return { id, label, hostname, ...(group ? { group } : {}) };
}

const hosts: ArchitectureHost[] = [
  host('h-web-01', 'web-01', '10.0.0.11', 'prod/web'),
  host('h-web-02', 'web-02', '10.0.0.12', 'prod/web'),
  host('h-db-01', 'db-01', '10.0.1.21', 'prod/db'),
  host('h-stage-01', 'stage-01', '10.0.2.31', 'staging/web'),
];

function declaration(overrides: Partial<ArchitectureDeclaration> = {}): ArchitectureDeclaration {
  return {
    id: 'arch-1',
    name: 'Production',
    version: 1,
    updatedAt: 0,
    units: [
      {
        id: 'web',
        name: 'Web',
        environment: 'prod',
        assets: [
          {
            assetKey: 'web-01',
            role: 'web',
            requirements: [{ kind: 'software', name: 'nginx', version: '1.25' }],
          },
        ],
      },
    ],
    ...overrides,
  };
}

test('an asset is resolved by its label', () => {
  const result = resolveArchitecture(declaration(), hosts);
  assert.equal(result.issues.length, 0);
  assert.equal(result.workItems.length, 1);
  const item = result.workItems[0];
  assert.equal(item.hostId, 'h-web-01');
  assert.equal(item.hostLabel, 'web-01');
  assert.equal(item.unitId, 'web');
  assert.equal(item.role, 'web');
  assert.deepEqual(item.requirements, [{ kind: 'software', name: 'nginx', version: '1.25' }]);
});

test('an asset is resolved by its id and by its hostname', () => {
  const byId = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{ assetKey: 'h-web-01', role: 'web', requirements: [{ kind: 'port', port: 443 }] }],
    }],
  }), hosts);
  assert.equal(byId.workItems[0].hostId, 'h-web-01');

  const byHostname = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{ assetKey: '10.0.0.12', role: 'web', requirements: [{ kind: 'port', port: 443 }] }],
    }],
  }), hosts);
  assert.equal(byHostname.workItems[0].hostId, 'h-web-02');
});

test('a key that matches no machine is reported and produces no work', () => {
  const result = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{ assetKey: 'nope', role: 'web', requirements: [{ kind: 'port', port: 443 }] }],
    }],
  }), hosts);
  assert.equal(result.workItems.length, 0);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'unresolved-asset');
  assert.equal(result.issues[0].assetKey, 'nope');
});

test('a key that matches two machines is reported as ambiguous', () => {
  const twins = [...hosts, host('h-web-03', 'web-01', '10.0.0.13', 'prod/web')];
  const result = resolveArchitecture(declaration(), twins);
  assert.equal(result.workItems.length, 0);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'ambiguous-asset');
  assert.deepEqual(result.issues[0].candidateHostIds?.sort(), ['h-web-01', 'h-web-03']);
});

test('two assets of one unit may not claim the same machine', () => {
  const result = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [
        { assetKey: 'web-01', role: 'web', requirements: [{ kind: 'port', port: 443 }] },
        { assetKey: '10.0.0.11', role: 'edge', requirements: [{ kind: 'port', port: 80 }] },
      ],
    }],
  }), hosts);
  assert.equal(result.workItems.length, 1);
  assert.equal(result.workItems[0].role, 'web');
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'duplicate-asset');
});

test('an asset with no requirement is reported and produces no work', () => {
  const result = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{ assetKey: 'web-01', role: 'web', requirements: [] }],
    }],
  }), hosts);
  assert.equal(result.workItems.length, 0);
  assert.equal(result.issues[0].code, 'empty-requirements');
});

test('a machine in another environment is reported as drift and still gets work', () => {
  const result = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{ assetKey: 'stage-01', role: 'web', requirements: [{ kind: 'port', port: 443 }] }],
    }],
  }), hosts);
  assert.equal(result.workItems.length, 1);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'environment-drift');
  assert.equal(result.issues[0].actualEnvironment, 'staging');
});

test('an empty vault resolves to nothing and does not throw', () => {
  const result = resolveArchitecture(declaration(), []);
  assert.deepEqual(result.workItems, []);
  assert.equal(result.issues.length, 1);
  assert.equal(result.issues[0].code, 'unresolved-asset');
});

test('a declaration with no units resolves to nothing', () => {
  const result = resolveArchitecture(declaration({ units: [] }), hosts);
  assert.deepEqual(result.workItems, []);
  assert.deepEqual(result.issues, []);
});

test('the requirements are carried verbatim', () => {
  const requirement = { kind: 'config', path: '/etc/app.conf', source: { kind: 'inline', content: 'x' } } as const;
  const result = resolveArchitecture(declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{ assetKey: 'web-01', role: 'web', requirements: [requirement] }],
    }],
  }), hosts);
  assert.deepEqual(result.workItems[0].requirements[0], requirement);
});

test('the resolved machine id is written back into the declaration', () => {
  const updated = backfillArchitectureHostIds(declaration(), hosts);
  assert.equal(updated.units[0].assets[0].hostId, 'h-web-01');
  // The original is untouched.
  assert.equal(declaration().units[0].assets[0].hostId, undefined);
});

test('a written-back id is used even when the label has changed', () => {
  const renamed = hosts.map(entry => (entry.id === 'h-web-01' ? { ...entry, label: 'renamed' } : entry));
  const withId = declaration({
    units: [{
      id: 'web',
      name: 'Web',
      environment: 'prod',
      assets: [{
        assetKey: 'web-01',
        role: 'web',
        hostId: 'h-web-01',
        requirements: [{ kind: 'port', port: 443 }],
      }],
    }],
  });
  const result = resolveArchitecture(withId, renamed);
  assert.equal(result.workItems[0].hostId, 'h-web-01');
});
