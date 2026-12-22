import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { I18nProvider } from '../../application/i18n/I18nProvider';
import { FleetRolloutCard } from './FleetRolloutCard';
import type { RolloutSnapshot } from '../../infrastructure/ai/harness/fleet/rolloutRegistry';
import type { FleetHostRecord } from '../../infrastructure/ai/harness/fleet/runStore';
import type { FleetHostStatus } from '../../infrastructure/ai/harness/fleet/types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

function host(hostId: string, label: string, status: FleetHostStatus, extra: Partial<FleetHostRecord> = {}): FleetHostRecord {
  return {
    hostId,
    label,
    hostname: `${hostId}.prod`,
    stepId: 's1',
    status,
    exitCode: status === 'succeeded' ? 0 : null,
    durationMs: 12,
    ...extra,
  };
}

function snapshot(overrides: Partial<RolloutSnapshot> = {}): RolloutSnapshot {
  return {
    runId: 'run-1',
    planId: 'plan-1',
    title: 'Upgrade nginx to 1.25',
    chatSessionId: 'chat-1',
    groupPath: 'prod/web',
    scopePaths: ['prod'],
    phase: 'running',
    startedAt: 1000,
    updatedAt: 1000,
    hosts: [host('h1', 'web-01', 'succeeded'), host('h2', 'web-02', 'running')],
    gates: [],
    live: true,
    ...overrides,
  };
}

function render(node: React.ReactElement): string {
  return renderToStaticMarkup(<I18nProvider locale="en">{node}</I18nProvider>);
}

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(<I18nProvider locale="en">{node}</I18nProvider>);
  });
  return renderer;
}

function findByTestId(renderer: ReactTestRenderer, testId: string) {
  return renderer.root.findAll(
    node => node.props['data-testid'] === testId,
    { deep: true },
  );
}

test('a live rollout shows its title, phase, progress and every machine', () => {
  const markup = render(<FleetRolloutCard rollout={snapshot()} />);
  assert.match(markup, /Upgrade nginx to 1\.25/);
  assert.match(markup, /Running/);
  assert.match(markup, /1 of 2 host\(s\) finished · 1 succeeded/);
  assert.match(markup, /prod\/web/);
  assert.match(markup, /web-01/);
  assert.match(markup, /web-02/);
  assert.match(markup, /exit 0/);
});

test('a running rollout offers pause and abort, a paused one offers resume', () => {
  const running = render(<FleetRolloutCard rollout={snapshot()} onPause={() => {}} onAbort={() => {}} onResume={() => {}} />);
  assert.match(running, /fleet-rollout-pause/);
  assert.match(running, /fleet-rollout-abort/);
  assert.doesNotMatch(running, /fleet-rollout-resume/);

  const paused = render(
    <FleetRolloutCard
      rollout={snapshot({ phase: 'paused', hosts: [host('h1', 'web-01', 'pending')], live: true })}
      onPause={() => {}}
      onAbort={() => {}}
      onResume={() => {}}
    />,
  );
  assert.match(paused, /fleet-rollout-resume/);
  assert.match(paused, /fleet-rollout-abort/);
  assert.doesNotMatch(paused, /fleet-rollout-pause/);
});

test('a finished rollout keeps no live control but still offers the rollback report', () => {
  const markup = render(
    <FleetRolloutCard
      rollout={snapshot({ phase: 'failed', live: false, hosts: [host('h1', 'web-01', 'failed', { reason: 'exit code 3' })] })}
      onPause={() => {}}
      onResume={() => {}}
      onAbort={() => {}}
      onRollback={() => {}}
    />,
  );
  assert.doesNotMatch(markup, /fleet-rollout-pause/);
  assert.doesNotMatch(markup, /fleet-rollout-resume/);
  assert.doesNotMatch(markup, /fleet-rollout-abort/);
  // The run is over, but the machine it changed still needs an inverse plan.
  assert.match(markup, /fleet-rollout-rollback/);
  assert.match(markup, /stays in the fleet history/);
});

test('a rollout that never reached a machine offers nothing to roll back', () => {
  const markup = render(
    <FleetRolloutCard
      rollout={snapshot({ phase: 'aborted', live: false, hosts: [host('h1', 'web-01', 'pending'), host('h2', 'web-02', 'skipped')] })}
      onRollback={() => {}}
    />,
  );
  assert.doesNotMatch(markup, /fleet-rollout-rollback/);
});

test('gate verdicts are listed with their reason', () => {
  const markup = render(
    <FleetRolloutCard
      rollout={snapshot({
        gates: [
          { stepId: 's1', batch: 0, kind: 'command', passed: true, at: 1000 },
          { stepId: 's1', batch: 1, kind: 'command', passed: false, reason: 'web-02 probe exited 7', at: 1100 },
        ],
      })}
    />,
  );
  assert.match(markup, /Batch 0 · command gate/);
  assert.match(markup, /Passed/);
  assert.match(markup, /Batch 1 · command gate/);
  assert.match(markup, /web-02 probe exited 7/);
  assert.match(markup, /Failed/);
});

test('a finished rollout starts folded and opens on a click', async () => {
  const renderer = await mount(
    <FleetRolloutCard
      rollout={snapshot({
        phase: 'completed',
        live: false,
        hosts: [host('h1', 'web-01', 'succeeded'), host('h2', 'web-02', 'failed', { reason: 'exit code 3' })],
      })}
    />,
  );
  assert.equal(findByTestId(renderer, 'fleet-rollout-host').length, 0);

  await act(async () => {
    findByTestId(renderer, 'fleet-rollout-toggle')[0].props.onClick();
  });
  assert.equal(findByTestId(renderer, 'fleet-rollout-host').length, 2);
  assert.match(JSON.stringify(renderer.toJSON()), /exit code 3/);
});

test('each control click reaches the injected callback exactly once', async () => {
  const calls: string[] = [];
  const renderer = await mount(
    <FleetRolloutCard
      rollout={snapshot()}
      onPause={() => calls.push('pause')}
      onAbort={() => calls.push('abort')}
      onRollback={() => calls.push('rollback')}
    />,
  );

  await act(async () => {
    findByTestId(renderer, 'fleet-rollout-pause')[0].props.onClick();
    findByTestId(renderer, 'fleet-rollout-abort')[0].props.onClick();
    findByTestId(renderer, 'fleet-rollout-rollback')[0].props.onClick();
  });
  assert.deepEqual(calls, ['pause', 'abort', 'rollback']);
});

test('a control in flight dims every button so a second click cannot double up', async () => {
  const renderer = await mount(<FleetRolloutCard rollout={snapshot()} onPause={() => {}} busy />);
  assert.equal(findByTestId(renderer, 'fleet-rollout-pause')[0].props.disabled, true);
});

test('a machine that was put back says so, and counts as finished', async () => {
  const renderer = await mount(
    <FleetRolloutCard
      rollout={snapshot({
        phase: 'rolled_back',
        live: false,
        hosts: [
          host('h1', 'web-01', 'restored', { reason: 'Command exited with code 1. The machine was put back.' }),
          host('h2', 'web-02', 'succeeded'),
        ],
      })}
    />,
  );
  await act(async () => {
    findByTestId(renderer, 'fleet-rollout-toggle')[0].props.onClick();
  });
  const markup = JSON.stringify(renderer.toJSON());

  assert.match(markup, /Rolled back/);
  assert.match(markup, /Restored/);
  assert.match(markup, /2 of 2 host\(s\) finished · 1 succeeded/);
  assert.match(markup, /1 restored/);
});

test('a machine the restore could not put back says a human is needed', async () => {
  const renderer = await mount(
    <FleetRolloutCard
      rollout={snapshot({
        phase: 'rolled_back',
        live: false,
        hosts: [host('h1', 'web-01', 'restore-failed', { reason: 'The restore failed: exit code 2' })],
      })}
      onRollback={() => {}}
    />,
  );
  await act(async () => {
    findByTestId(renderer, 'fleet-rollout-toggle')[0].props.onClick();
  });
  const markup = JSON.stringify(renderer.toJSON());

  assert.match(markup, /Restore failed/);
  assert.match(markup, /1 need a human/);
  // A machine that may be half changed still needs an inverse plan.
  assert.match(markup, /fleet-rollout-rollback/);
});

test('only a finished receipt can be dismissed, even while the agent replies', async () => {
  const onDismiss = () => { clicks++; };
  let clicks = 0;
  assert.doesNotMatch(render(<FleetRolloutCard rollout={snapshot()} onDismiss={onDismiss} />), /fleet-rollout-close/);
  const renderer = await mount(<FleetRolloutCard rollout={snapshot({ live: false, phase: 'failed' })} busy onDismiss={onDismiss} />);
  await act(async () => { renderer.root.findByProps({ 'data-testid': 'fleet-rollout-close' }).props.onClick(); });
  assert.equal(clicks, 1);
  await act(async () => renderer.unmount());
});
