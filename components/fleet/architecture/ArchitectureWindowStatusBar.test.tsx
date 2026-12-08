/**
 * The caption on the window that is doing the architecture work.
 *
 * The bar is the operator's only view into what is happening in a window they
 * are not reading, so it has to say what the machine is for and what the agent
 * has said — in the agent's own words.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';

import { I18nProvider } from '../../../application/i18n/I18nProvider';
import type { ArchitectureWindowTask } from '../../../application/state/architectureWindowsStore';
import { ArchitectureWindowStatusBar } from './ArchitectureWindowStatusBar';

function task(overrides: Partial<ArchitectureWindowTask> = {}): ArchitectureWindowTask {
  return {
    planId: 'plan-1',
    stepId: 'arch-h1',
    hostId: 'h1',
    hostLabel: 'web-01',
    unitName: 'Web',
    role: 'Frontend',
    requirements: ['nginx 1.25'],
    status: 'running',
    sessionId: 'session-9',
    lastMessage: null,
    updatedAt: 1000,
    ...overrides,
  };
}

function markup(props: { task: ArchitectureWindowTask | null }): string {
  return renderToStaticMarkup(
    <I18nProvider locale="en">
      <ArchitectureWindowStatusBar task={props.task} />
    </I18nProvider>,
  );
}

test('a window with no architecture work shows no bar at all', () => {
  assert.equal(markup({ task: null }), '');
});

test('the bar names the machine, the business and what it is expected to have', () => {
  const html = markup({ task: task() });

  assert.match(html, /data-testid="architecture-window-status"/);
  assert.match(html, /data-status="running"/);
  assert.match(html, /data-host-id="h1"/);
  assert.match(html, /web-01/);
  assert.match(html, /Web/);
  assert.match(html, /nginx 1\.25/);
  assert.match(html, /Configuring/);
});

test('several requirements are summarised as the first one and a count', () => {
  const html = markup({
    task: task({ requirements: ['nginx 1.25', 'nginx (running)', '443/tcp'] }),
  });

  assert.match(html, /nginx 1\.25 and 2 more/);
});

test('the agent\'s last sentence is the operator\'s own reading of the work', () => {
  const html = markup({
    task: task({
      status: 'succeeded',
      lastMessage: 'nginx 1.25 is running and answering on 443',
    }),
  });

  assert.match(html, /data-status="succeeded"/);
  assert.match(html, /Done/);
  assert.match(html, /nginx 1\.25 is running and answering on 443/);
});

test('a failed machine says so, and keeps the agent\'s reason', () => {
  const html = markup({
    task: task({ status: 'failed', lastMessage: 'the repository has no package for nginx 1.25' }),
  });

  assert.match(html, /data-status="failed"/);
  assert.match(html, /Failed/);
  assert.match(html, /the repository has no package for nginx 1\.25/);
});
