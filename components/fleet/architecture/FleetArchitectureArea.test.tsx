/**
 * The architecture area: the document, the preview, and the start.
 *
 * The area is where the operator writes down what each machine is for, so what
 * matters is that the list beside the editor is the document read back against
 * the vault — what it shows is what the plan will contain — and that nothing
 * runs until the card is approved.
 */

import test, { beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../../application/i18n/I18nProvider';
import {
  _resetArchitectureStoreForTests,
  requestArchitectureOpen,
  saveArchitectureDocument,
} from '../../../application/state/architectureStore';
import {
  _resetArchitectureRunForTests,
  getArchitectureRunState,
} from '../../../application/state/architectureRunController';
import {
  _resetArchitectureWindowsForTests,
  registerArchitectureWindows,
  setArchitectureWindowStatus,
} from '../../../application/state/architectureWindowsStore';
import { parseArchitectureDocument } from '../../../domain/architectureDocument';
import {
  clearAllInteractions,
  getPendingInteractionRequests,
} from '../../../infrastructure/ai/shared/interaction/gate';
import type { Host } from '../../../types';
import { FleetArchitectureArea } from './FleetArchitectureArea';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const HOSTS: Host[] = [
  { id: 'h1', label: 'web-01', hostname: '10.0.0.1', username: 'root', group: 'prod/web', tags: [], os: 'linux' },
  { id: 'h2', label: 'web-02', hostname: '10.0.0.2', username: 'root', group: 'prod/web', tags: [], os: 'linux' },
];

const DOCUMENT = `name: Web tier
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: Frontend
        requirements:
          - kind: software
            name: nginx
            version: "1.25"
      - assetKey: web-02
        role: Backend
        requirements:
          - kind: service
            name: api
            state: running
`;

beforeEach(() => {
  clearAllInteractions();
  _resetArchitectureStoreForTests();
  _resetArchitectureRunForTests();
  _resetArchitectureWindowsForTests();
});

/** Everything a subtree renders as text, ignoring markup. */
function text(node: unknown): string {
  if (typeof node === 'string' || typeof node === 'number') return String(node);
  if (Array.isArray(node)) return node.map(text).join('');
  if (node && typeof node === 'object' && 'children' in node) {
    return text((node as { children?: unknown }).children);
  }
  return '';
}

async function mountArea(hosts: Host[] = HOSTS): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <FleetArchitectureArea hosts={hosts} />
      </I18nProvider>,
    );
  });
  return renderer;
}

async function mountAreaWithNotify(hosts: Host[] = HOSTS): Promise<{
  renderer: ReactTestRenderer;
  notices: string[];
}> {
  const notices: string[] = [];
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(
      <I18nProvider locale="en">
        <FleetArchitectureArea
          hosts={hosts}
          onNotify={message => { notices.push(message); }}
        />
      </I18nProvider>,
    );
  });
  return { renderer, notices };
}

function all(renderer: ReactTestRenderer, testId: string) {
  return renderer.root.findAll(node => node.props['data-testid'] === testId, { deep: true });
}

function one(renderer: ReactTestRenderer, testId: string) {
  return all(renderer, testId)[0];
}

async function write(renderer: ReactTestRenderer, value: string): Promise<void> {
  await act(async () => {
    one(renderer, 'fleet-architecture-editor').props.onChange({ target: { value } });
  });
}

test('the list beside the editor is the document read back against the vault', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);

  const machines = all(renderer, 'fleet-architecture-machine');
  assert.deepEqual(
    machines.map(node => node.props['data-host-id']),
    ['h1', 'h2'],
  );
  // The requirements are the operator's own lines, not a paraphrase.
  const rows = machines.map(node => text(node));
  assert.match(rows[0], /web-01/);
  assert.match(rows[0], /nginx 1\.25/);
  assert.match(rows[1], /api \(running\)/);
  // Both machines serve the same business, and the role reads as it was written.
  assert.match(rows[0], /Web · Frontend/);
});

test('a key that names no machine is reported, and the machine it is about is left out', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT.replace('assetKey: web-02', 'assetKey: web-99'));

  const issues = all(renderer, 'fleet-architecture-issues');
  assert.equal(issues.length, 1);
  assert.match(text(issues[0]), /No machine in the vault matches "web-99"/);
  // The machine that did resolve is still there.
  assert.equal(all(renderer, 'fleet-architecture-machine').length, 1);
});

test('a machine that belongs to no environment says so, rather than naming an empty one', async () => {
  const renderer = await mountArea([
    { id: 'h1', label: 'lonely-01', hostname: '10.0.0.9', username: 'root', tags: [], os: 'linux' },
  ]);
  await write(renderer, `name: Web tier
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: lonely-01
        role: Frontend
        requirements:
          - kind: software
            name: nginx
`);

  const issues = all(renderer, 'fleet-architecture-issues');
  assert.equal(issues.length, 1);
  assert.match(text(issues[0]), /"lonely-01" is in no environment, but Web claims one/);
});

test('a document that does not parse says where, and nothing can be started', async () => {
  const renderer = await mountArea();
  await write(renderer, `name: Web tier
units:
  - id: web
    name: Web
    environment: prod
    assets:
      - assetKey: web-01
        role: Frontend
        requirments:
          - kind: software
            name: nginx
`);

  const errors = all(renderer, 'fleet-architecture-document-errors');
  assert.equal(errors.length, 1);
  assert.match(text(errors[0]), /is not a known field/);
  // A document with an error yields no declaration, so there is nothing to plan.
  assert.equal(one(renderer, 'fleet-architecture-start').props.disabled, true);
});

test('starting raises the panel\'s own card, one step per machine', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);
  await act(async () => {
    one(renderer, 'fleet-architecture-goal').props.onChange({ target: { value: 'Bring the web tier up' } });
  });
  await act(async () => { one(renderer, 'fleet-architecture-start').props.onClick(); });

  assert.equal(getArchitectureRunState().phase, 'awaiting-approval');
  const pending = getPendingInteractionRequests();
  assert.equal(pending.length, 1);
  const card = pending[0];
  assert.equal(card.kind, 'plan-approval');
  // The chat renders the 'huntian' source only, so this card stays in the panel.
  assert.equal(card.source, 'fleet-panel');
  assert.equal(card.title, 'Bring the web tier up');
  assert.deepEqual(card.steps?.map(step => step.title), ['web-01', 'web-02']);
  assert.deepEqual(card.steps?.map(step => step.hosts), [['h1'], ['h2']]);
});

test('a declaration that names no machine cannot be started', async () => {
  const renderer = await mountArea([]);
  await write(renderer, DOCUMENT);

  assert.equal(one(renderer, 'fleet-architecture-start').props.disabled, true);
  await act(async () => { one(renderer, 'fleet-architecture-start').props.onClick(); });
  assert.equal(getPendingInteractionRequests().length, 0);
});

test('a saved declaration is kept, and the area opens it', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);
  await act(async () => { one(renderer, 'fleet-architecture-save').props.onClick(); });

  const chips = all(renderer, 'fleet-architecture-declaration');
  assert.equal(chips.length, 1);
  assert.match(text(chips[0]), /Web tier/);
  // The chip is the one on screen, so the editor and the chip agree.
  assert.equal(chips[0].props['aria-pressed'], true);
  // The editor still holds the document: saving does not rewrite it.
  assert.match(one(renderer, 'fleet-architecture-editor').props.value, /name: Web tier/);
});

test('deleting a declaration empties the list', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);
  await act(async () => { one(renderer, 'fleet-architecture-save').props.onClick(); });
  assert.equal(all(renderer, 'fleet-architecture-declaration').length, 1);

  await act(async () => { one(renderer, 'fleet-architecture-delete').props.onClick(); });
  assert.equal(all(renderer, 'fleet-architecture-declaration').length, 0);
  assert.match(text(renderer.toJSON()), /No declarations yet/);
});

/** Keeps a document the way the conversation's writer does, and asks for it to be opened. */
async function writeFromTheConversation(document: string): Promise<void> {
  const parsed = parseArchitectureDocument(document);
  assert.ok(parsed.ok, 'the document should parse');
  await act(async () => {
    const saved = saveArchitectureDocument(parsed.declaration);
    requestArchitectureOpen(saved.id);
  });
}

test('a document the conversation produced is opened', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);
  await act(async () => { one(renderer, 'fleet-architecture-save').props.onClick(); });
  assert.match(one(renderer, 'fleet-architecture-editor').props.value, /name: Web tier/);

  // The conversation settles a second architecture and the app keeps it.
  await writeFromTheConversation(DOCUMENT.replace('Web tier', 'Data tier'));

  // The operator is now reading the document that was agreed.
  assert.match(one(renderer, 'fleet-architecture-editor').props.value, /name: Data tier/);
  assert.equal(all(renderer, 'fleet-architecture-declaration').length, 2);
});

test('what the operator is typing is not replaced by a document the conversation wrote', async () => {
  const renderer = await mountArea();
  // Unsaved edits: the editor holds a document of its own.
  await write(renderer, DOCUMENT.replace('Web tier', 'Operator draft'));

  await writeFromTheConversation(DOCUMENT.replace('Web tier', 'Data tier'));

  assert.match(one(renderer, 'fleet-architecture-editor').props.value, /name: Operator draft/);
});

test('the operator is told that the conversation wrote the document', async () => {
  const { renderer, notices } = await mountAreaWithNotify();

  await writeFromTheConversation(DOCUMENT.replace('Web tier', 'Data tier'));

  assert.match(one(renderer, 'fleet-architecture-editor').props.value, /name: Data tier/);
  assert.equal(notices.length, 1);
  assert.match(notices[0], /Data tier/);
});

test('an unsaved edit says so, and saving takes the mark away', async () => {
  const renderer = await mountArea();
  assert.equal(all(renderer, 'fleet-architecture-unsaved').length, 0);

  await write(renderer, DOCUMENT);
  assert.equal(all(renderer, 'fleet-architecture-unsaved').length, 1);

  await act(async () => { one(renderer, 'fleet-architecture-save').props.onClick(); });
  assert.equal(all(renderer, 'fleet-architecture-unsaved').length, 0);
});

test('the card over the document carries the declaration it holds', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);

  assert.match(text(one(renderer, 'fleet-architecture')), /Declaration/);
  assert.match(text(one(renderer, 'fleet-architecture')), /Web tier/);
});

test('the machines of the run are listed with what the agent said about them', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);

  await act(async () => {
    registerArchitectureWindows('plan-1', [
      {
        stepId: 'arch-h1',
        hostId: 'h1',
        hostLabel: 'web-01',
        unitName: 'Web',
        role: 'Frontend',
        requirements: ['nginx 1.25'],
      },
    ]);
    setArchitectureWindowStatus('h1', 'succeeded', 'nginx 1.25 is installed and running.');
  });

  const rows = all(renderer, 'fleet-architecture-machine-window');
  assert.equal(rows.length, 1);
  assert.equal(rows[0].props['data-host-id'], 'h1');
  assert.equal(rows[0].props['data-status'], 'succeeded');
  // The caption is the agent's own sentence, not a summary of it.
  assert.match(text(rows[0]), /nginx 1\.25 is installed and running\./);
});

test('a machine that failed keeps the reason the agent gave', async () => {
  const renderer = await mountArea();
  await write(renderer, DOCUMENT);

  await act(async () => {
    registerArchitectureWindows('plan-1', [
      {
        stepId: 'arch-h1',
        hostId: 'h1',
        hostLabel: 'web-01',
        unitName: 'Web',
        role: 'Frontend',
        requirements: ['nginx 1.25'],
      },
    ]);
    setArchitectureWindowStatus('h1', 'failed', 'The mirror was unreachable.');
  });

  const rows = all(renderer, 'fleet-architecture-machine-window');
  assert.equal(rows[0].props['data-status'], 'failed');
  assert.match(text(rows[0]), /The mirror was unreachable\./);
  assert.match(text(rows[0]), /Failed/);
});
