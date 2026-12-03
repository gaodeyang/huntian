import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestInstance, type ReactTestRenderer } from 'react-test-renderer';
import { I18nProvider } from '../../application/i18n/I18nProvider';
import {
  collectAutoRejected,
  findDecisionContradictions,
  PlanApprovalCard,
  type PlanApprovalSubmitPayload,
} from './PlanApprovalCard';
import type {
  InteractionRequest,
  PlanStepView,
} from '../../infrastructure/ai/shared/interaction/types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const twoStepRequest: InteractionRequest = {
  interactionId: 'int-plan-1',
  kind: 'plan-approval',
  source: 'huntian',
  backend: 'policy-ops',
  chatSessionId: 'chat-1',
  title: 'Restart nginx safely',
  planId: 'plan_1',
  persistence: 'session',
  allowDefer: true,
  steps: [
    {
      id: 's1',
      title: 'Check the error log',
      hosts: ['web-1'],
      invocation: {
        capabilityId: 'terminal.execute',
        args: { sessionId: 'web-1', command: 'tail -n 20 /var/log/nginx/error.log' },
      },
    },
    {
      id: 's2',
      title: 'Restart nginx',
      detail: 'Graceful restart during low traffic',
      hosts: ['web-1'],
      dependsOn: ['s1'],
      invocation: {
        capabilityId: 'terminal.execute',
        args: { sessionId: 'web-1', command: 'systemctl restart nginx' },
      },
    },
  ],
};

const findButtons = (renderer: ReactTestRenderer, labelKey: string) => renderer.root
  .findAllByType('button')
  .filter((button) => button.children.join('') === labelKey);

const findButton = (renderer: ReactTestRenderer, labelKey: string) => {
  const matches = findButtons(renderer, labelKey);
  assert.equal(matches.length, 1, `expected exactly one "${labelKey}" button`);
  return matches[0];
};

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(node);
  });
  return renderer;
}

async function click(button: ReactTestInstance) {
  await act(async () => {
    (button.props.onClick as () => unknown)();
    await Promise.resolve();
  });
}

// --- cascade helpers (mirror the OpsPlanStore invariants) --------------------

test('collectAutoRejected cascades rejections transitively', () => {
  const steps: PlanStepView[] = [
    { id: 's1', title: 'a' },
    { id: 's2', title: 'b', dependsOn: ['s1'] },
    { id: 's3', title: 'c', dependsOn: ['s2'] },
    { id: 's4', title: 'd' },
  ];
  const cascade = collectAutoRejected(steps, { s1: 'rejected', s4: 'approved' });
  assert.equal(cascade.get('s2'), 's1');
  assert.equal(cascade.get('s3'), 's2');
  assert.equal(cascade.has('s4'), false);
  assert.equal(cascade.has('s1'), false);
});

test('findDecisionContradictions flags approving a dependent of a rejected step', () => {
  const steps: PlanStepView[] = [
    { id: 's1', title: 'a' },
    { id: 's2', title: 'b', dependsOn: ['s1'] },
  ];
  assert.deepEqual(
    findDecisionContradictions(steps, { s1: 'rejected', s2: 'approved' }),
    [{ stepId: 's2', dependencyId: 's1' }],
  );
  assert.deepEqual(findDecisionContradictions(steps, { s1: 'approved', s2: 'approved' }), []);
});

// --- rendering ---------------------------------------------------------------

test('PlanApprovalCard renders the goal, frozen invocations and localized chrome', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanApprovalCard request={twoStepRequest} onSubmit={() => {}} onDefer={() => {}} />
    </I18nProvider>,
  );
  assert.match(markup, /Restart nginx safely/);
  assert.match(markup, /Check the error log/);
  assert.match(markup, /Restart nginx</);
  assert.match(markup, /terminal\.execute/);
  assert.match(markup, /Approve all/);
  assert.match(markup, /Reject all/);
  assert.match(markup, /Submit decisions/);
  assert.match(markup, /Answer later/);
});

test('the approval card shows the restore pair before the user approves it', () => {
  const request: InteractionRequest = {
    ...twoStepRequest,
    steps: [
      {
        ...twoStepRequest.steps[1],
        restore: {
          backupCommand: 'cp nginx.conf nginx.conf.bak',
          restoreCommand: 'cp nginx.conf.bak nginx.conf',
        },
      },
    ],
  };
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanApprovalCard request={request} onSubmit={() => {}} onDefer={() => {}} />
    </I18nProvider>,
  );

  assert.match(markup, /Backup and restore/);
  assert.match(markup, /cp nginx\.conf nginx\.conf\.bak/);
  assert.match(markup, /cp nginx\.conf\.bak nginx\.conf/);
});

test('a step with a backup but no undo shows only the backup', () => {
  const request: InteractionRequest = {
    ...twoStepRequest,
    steps: [
      {
        ...twoStepRequest.steps[1],
        restore: { backupCommand: 'cp nginx.conf nginx.conf.bak', restoreCommand: '' },
      },
    ],
  };
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <PlanApprovalCard request={request} onSubmit={() => {}} onDefer={() => {}} />
    </I18nProvider>,
  );

  assert.match(markup, /Backup and restore/);
  assert.match(markup, /cp nginx\.conf nginx\.conf\.bak/);
  assert.ok(!markup.includes('Restore command'));
});

test('submit stays disabled until a decision exists, then submits approve-all', async () => {
  const payloads: PlanApprovalSubmitPayload[] = [];
  const renderer = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  const submit = findButton(renderer, 'ai.plan.submit');
  assert.equal(submit.props.disabled, true);

  await click(findButton(renderer, 'ai.interaction.approveAll'));
  assert.equal(submit.props.disabled, false);
  await click(submit);

  assert.deepEqual(payloads, [{
    decisions: { s1: 'approved', s2: 'approved' },
  }]);
  await act(async () => { renderer.unmount(); });
});

test('rejecting a step cascades to dependents and disables their controls', async () => {
  const payloads: PlanApprovalSubmitPayload[] = [];
  const renderer = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  await click(findButtons(renderer, 'ai.plan.reject')[0]);

  // The dependent shows the cascade notice and its own controls are disabled.
  const notice = renderer.root
    .findAllByType('div')
    .find((node) => node.children.join('') === 'ai.plan.autoRejected');
  assert.ok(notice, 'expected the auto-rejected notice on the dependent step');
  const dependentButtons = [
    ...findButtons(renderer, 'ai.plan.approve'),
    ...findButtons(renderer, 'ai.plan.reject'),
  ];
  assert.equal(dependentButtons[1].props.disabled, true);
  assert.equal(dependentButtons[3].props.disabled, true);

  await click(findButton(renderer, 'ai.plan.submit'));
  assert.deepEqual(payloads, [{
    decisions: { s1: 'rejected', s2: 'rejected' },
  }]);
  await act(async () => { renderer.unmount(); });
});

test('clicking the active decision again clears it', async () => {
  const renderer = await mount(
    <PlanApprovalCard request={twoStepRequest} onSubmit={() => {}} />,
  );
  const approve = findButtons(renderer, 'ai.plan.approve')[0];
  await click(approve);
  const submit = findButton(renderer, 'ai.plan.submit');
  assert.equal(submit.props.disabled, false);
  await click(findButtons(renderer, 'ai.plan.approve')[0]);
  assert.equal(submit.props.disabled, true);
  await act(async () => { renderer.unmount(); });
});

test('a step without a frozen invocation cannot be approved', async () => {
  const payloads: PlanApprovalSubmitPayload[] = [];
  const request: InteractionRequest = {
    ...twoStepRequest,
    steps: [{ id: 's1', title: 'Vague step' }],
  };
  const renderer = await mount(
    <PlanApprovalCard
      request={request}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  const approve = findButtons(renderer, 'ai.plan.approve')[0];
  assert.equal(approve.props.disabled, true);
  const missing = renderer.root
    .findAllByType('div')
    .find((node) => node.children.join('') === 'ai.plan.missingInvocation');
  assert.ok(missing, 'expected the missing-invocation warning');

  // Approve-all skips it, so nothing can be submitted; reject-all still works.
  await click(findButton(renderer, 'ai.interaction.approveAll'));
  assert.equal(findButton(renderer, 'ai.plan.submit').props.disabled, true);
  await click(findButton(renderer, 'ai.interaction.rejectAll'));
  await click(findButton(renderer, 'ai.plan.submit'));
  assert.deepEqual(payloads, [{ decisions: { s1: 'rejected' } }]);
  await act(async () => { renderer.unmount(); });
});

// --- editing -----------------------------------------------------------------

test('editing a step freezes new args and marks the step edited', async () => {
  const payloads: PlanApprovalSubmitPayload[] = [];
  const renderer = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  await click(findButtons(renderer, 'ai.interaction.editStep')[0]);
  const textareas = renderer.root.findAllByType('textarea');
  assert.equal(textareas.length, 2, 'detail + args editors');
  assert.match(textareas[1].props.value, /tail -n 20/);

  await act(async () => {
    textareas[1].props.onChange({
      target: { value: JSON.stringify({ sessionId: 'web-1', command: 'tail -n 50 /var/log/nginx/error.log' }) },
    });
  });
  await click(findButton(renderer, 'ai.plan.saveEdit'));

  const badge = renderer.root
    .findAllByType('span')
    .find((node) => node.children.join('') === 'ai.plan.editedBadge');
  assert.ok(badge, 'expected the edited badge after saving');

  await click(findButtons(renderer, 'ai.plan.approve')[1]);
  await click(findButton(renderer, 'ai.plan.submit'));

  assert.deepEqual(payloads, [{
    decisions: { s1: 'edited', s2: 'approved' },
    edits: {
      s1: {
        title: 'Check the error log',
        invocation: {
          capabilityId: 'terminal.execute',
          args: { sessionId: 'web-1', command: 'tail -n 50 /var/log/nginx/error.log' },
        },
      },
    },
  }]);
  await act(async () => { renderer.unmount(); });
});

test('invalid edits block saving with inline reasons', async () => {
  const renderer = await mount(
    <PlanApprovalCard request={twoStepRequest} onSubmit={() => {}} />,
  );
  await click(findButtons(renderer, 'ai.interaction.editStep')[0]);

  const titleInput = renderer.root.findAllByProps({ type: 'text' })[0];
  const argsArea = renderer.root.findAllByType('textarea')[1];

  await act(async () => {
    argsArea.props.onChange({ target: { value: '{not json' } });
  });
  await click(findButton(renderer, 'ai.plan.saveEdit'));
  let alert = renderer.root.findAllByProps({ role: 'alert' })[0];
  assert.equal(alert.children.join(''), 'ai.plan.argsNotJson');

  await act(async () => {
    renderer.root.findAllByType('textarea')[1].props.onChange({ target: { value: '[1,2]' } });
  });
  await click(findButton(renderer, 'ai.plan.saveEdit'));
  alert = renderer.root.findAllByProps({ role: 'alert' })[0];
  assert.equal(alert.children.join(''), 'ai.plan.argsNotObject');

  await act(async () => {
    renderer.root.findAllByType('textarea')[1].props.onChange({ target: { value: '{}' } });
    titleInput.props.onChange({ target: { value: '   ' } });
  });
  await click(findButton(renderer, 'ai.plan.saveEdit'));
  alert = renderer.root.findAllByProps({ role: 'alert' })[0];
  assert.equal(alert.children.join(''), 'ai.plan.titleRequired');

  // The editor is still open — cancel closes it without recording an edit.
  await click(findButton(renderer, 'common.cancel'));
  assert.equal(renderer.root.findAllByType('textarea').length, 0);
  await act(async () => { renderer.unmount(); });
});

// --- footer actions ------------------------------------------------------------

test('defer and skip report their statuses and note rides along', async () => {
  const actions: string[] = [];
  const payloads: PlanApprovalSubmitPayload[] = [];
  const renderer = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={(payload) => { payloads.push(payload); }}
      onSkip={() => { actions.push('skip'); }}
      onDefer={() => { actions.push('defer'); }}
    />,
  );

  await click(findButton(renderer, 'ai.interaction.defer'));
  await act(async () => { renderer.unmount(); });
  assert.deepEqual(actions, ['defer']);

  const second = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={(payload) => { payloads.push(payload); }}
      onSkip={() => { actions.push('skip'); }}
    />,
  );
  await click(findButton(second, 'ai.interaction.skip'));
  assert.deepEqual(actions, ['defer', 'skip']);
  await act(async () => { second.unmount(); });

  // A fresh card: skip/defer lock `submitting` by design (the gate clears the
  // live card), so the note path gets its own mount.
  const third = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );
  const noteInput = third.root.findAllByProps({ type: 'text' })[0];
  await act(async () => {
    noteInput.props.onChange({ target: { value: ' take care with prod ' } });
  });
  await click(findButton(third, 'ai.interaction.rejectAll'));
  await click(findButton(third, 'ai.plan.submit'));
  assert.deepEqual(payloads, [{
    decisions: { s1: 'rejected', s2: 'rejected' },
    note: 'take care with prod',
  }]);
  await act(async () => { third.unmount(); });
});

test('a rejected submit renders inline and keeps the card alive', async () => {
  const renderer = await mount(
    <PlanApprovalCard
      request={twoStepRequest}
      onSubmit={async () => { throw new Error('gate closed'); }}
    />,
  );
  await click(findButton(renderer, 'ai.interaction.approveAll'));
  const submit = findButton(renderer, 'ai.plan.submit');
  await click(submit);

  const errorLine = renderer.root
    .findAllByType('p')
    .find((line) => line.children.join('') === 'gate closed');
  assert.ok(errorLine, 'expected the rejection message to render inline');
  assert.equal(submit.props.disabled, false);
  await act(async () => { renderer.unmount(); });
});
