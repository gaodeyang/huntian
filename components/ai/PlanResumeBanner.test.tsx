import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { I18nProvider } from '../../application/i18n/I18nProvider';
import { PlanResumeBanner } from './PlanResumeBanner';
import type { PlanBannerState } from '../../application/state/usePlanResumeBanner';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const resumeState: PlanBannerState = {
  kind: 'resume',
  planId: 'plan-1',
  goal: 'Rolling restart of nginx',
  interrupted: ['s2'],
};

const readOnlyState: PlanBannerState = {
  kind: 'read-only',
  planId: 'plan-1',
  goal: 'Rolling restart of nginx',
  interrupted: [],
  ownerWindowId: 42,
};

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(node);
  });
  return renderer;
}

test('resume variant renders the localized chrome, goal and Resume button', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanResumeBanner state={resumeState} onResume={() => {}} />
    </I18nProvider>,
  );
  assert.match(markup, /Interrupted plan/);
  assert.match(markup, /Rolling restart of nginx/);
  assert.match(markup, /Resume</);
});

test('read-only variant renders the notice and no Resume button', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanResumeBanner state={readOnlyState} />
    </I18nProvider>,
  );
  assert.match(markup, /Plan running in another window/);
  assert.match(markup, /read-only here/);
  assert.doesNotMatch(markup, /plan-banner-resume-button/);
});

test('unknown effects require a human check and never present a normal resume button', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanResumeBanner state={{ ...resumeState, recovery: { kind: 'unknown', stepId: 's2', targets: ['web-a'] } }}
        onResume={() => assert.fail('no replay')} onEnd={() => {}} />
    </I18nProvider>,
  );
  assert.match(markup, /unknown/i);
  assert.match(markup, /web-a/);
  assert.match(markup, /plan-banner-end-button/);
  assert.doesNotMatch(markup, /plan-banner-resume-button/);
});

test('a recorded file target offers metadata inspection, not retry', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="zh-CN">
      <PlanResumeBanner state={{ ...resumeState, recovery: { kind: 'unknown', stepId: 's2', targets: ['web-a'],
        inspection: { path: '/example', targets: [{ host: 'web-a', hostId: 'h1', hostname: 'example.test' }] },
      } }} onResume={() => {}} />
    </I18nProvider>,
  );
  assert.match(markup, /核对文件状态/);
  assert.doesNotMatch(markup, />恢复</);
});

test('clicking Resume invokes the callback', async () => {
  let clicks = 0;
  const renderer = await mount(
    <I18nProvider locale="en">
      <PlanResumeBanner state={resumeState} onResume={() => { clicks += 1; }} />
    </I18nProvider>,
  );
  const button = renderer.root.findAllByProps({ 'data-testid': 'plan-banner-resume-button' })[0];
  assert.ok(button);
  await act(async () => {
    (button.props.onClick as () => unknown)();
    await Promise.resolve();
  });
  assert.equal(clicks, 1);
  await act(async () => { renderer.unmount(); });
});

test('the disabled prop is forwarded to the Resume button', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanResumeBanner state={resumeState} onResume={() => {}} disabled />
    </I18nProvider>,
  );
  assert.match(markup, /disabled/);
});

test('the resume button is omitted when no callback is supplied', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanResumeBanner state={resumeState} />
    </I18nProvider>,
  );
  assert.doesNotMatch(markup, /plan-banner-resume-button/);
});

test('ending requires confirmation, can be cancelled and never calls Resume', async () => {
  let ends = 0;
  const renderer = await mount(
    <I18nProvider locale="en">
      <PlanResumeBanner state={{ ...resumeState, failedStepId: 's2' }} onEnd={() => { ends++; }} onResume={() => assert.fail('unexpected resume')} />
    </I18nProvider>,
  );
  const end = () => renderer.root.findByProps({ 'data-testid': 'plan-banner-end-button' });
  await act(async () => { end().props.onClick(); });
  assert.equal(ends, 0);
  assert.match(JSON.stringify(renderer.toJSON()), /will not be rolled back/);
  await act(async () => { renderer.root.findAllByType('button')[1].props.onClick(); });
  assert.equal(ends, 0);
  await act(async () => { end().props.onClick(); });
  await act(async () => { end().props.onClick(); });
  assert.equal(ends, 1);
  await act(async () => { renderer.unmount(); });
});

test('a confirmation cannot carry over to a different plan while streaming', async () => {
  let ends = 0;
  const view = (id: string) => <I18nProvider locale="en">
    <PlanResumeBanner state={{ ...resumeState, planId: id }} onEnd={() => { ends++; }} disabled />
  </I18nProvider>;
  const renderer = await mount(view('first'));
  const end = () => renderer.root.findByProps({ 'data-testid': 'plan-banner-end-button' });
  assert.equal(end().props.disabled, false);
  await act(async () => { await end().props.onClick(); });
  await act(async () => renderer.update(view('second')));
  await act(async () => { await end().props.onClick(); });
  assert.equal(ends, 0);
  await act(async () => renderer.unmount());
});
