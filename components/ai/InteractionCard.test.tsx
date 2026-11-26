import test from 'node:test';
import assert from 'node:assert/strict';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { I18nProvider } from '../../application/i18n/I18nProvider';
import { InteractionCard, type InteractionCardSubmitPayload } from './InteractionCard';
import type { InteractionRequest } from '../../infrastructure/ai/shared/interaction/types';

(globalThis as typeof globalThis & { IS_REACT_ACT_ENVIRONMENT: boolean })
  .IS_REACT_ACT_ENVIRONMENT = true;

const baseRequest: InteractionRequest = {
  interactionId: 'int-1',
  kind: 'select',
  source: 'huntian',
  backend: 'policy-ops',
  chatSessionId: 'chat-1',
  title: 'Which service should I restart?',
  persistence: 'turn',
};

const findButton = (renderer: ReactTestRenderer, labelKey: string) => renderer.root
  .findAllByType('button')
  .find((button) => button.children.join('') === labelKey);

const findInputByPlaceholder = (renderer: ReactTestRenderer, placeholderKey: string) => renderer.root
  .findAllByProps({ type: 'text' })
  .find((input) => input.props.placeholder === placeholderKey);

async function mount(node: React.ReactElement): Promise<ReactTestRenderer> {
  let renderer!: ReactTestRenderer;
  await act(async () => {
    renderer = create(node);
  });
  return renderer;
}

test('InteractionCard renders the localized select card with note, skip and defer', () => {
  const markup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <InteractionCard
        request={{
          ...baseRequest,
          why: 'Two services match the description.',
          options: [
            { value: 'nginx', label: 'Nginx', description: 'web tier' },
            { value: 'redis', label: 'Redis' },
          ],
          allowDefer: true,
        }}
        allowNote
        onSubmit={() => {}}
        onSkip={() => {}}
        onDefer={() => {}}
      />
    </I18nProvider>,
  );

  assert.match(markup, /Which service should I restart\?/);
  assert.match(markup, /Two services match the description\./);
  assert.match(markup, /Nginx/);
  assert.match(markup, /web tier/);
  assert.match(markup, /Add a note \(optional\)/);
  assert.match(markup, /Continue/);
  assert.match(markup, /Skip/);
  assert.match(markup, /Answer later/);
});

test('InteractionCard renders nothing for confirm and delegates plan-approval', () => {
  const confirmMarkup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <InteractionCard request={{ ...baseRequest, kind: 'confirm' }} onSubmit={() => {}} />
    </I18nProvider>,
  );
  assert.equal(confirmMarkup, '');

  const planMarkup = renderToStaticMarkup(
    <I18nProvider locale="en">
      <InteractionCard
        request={{
          ...baseRequest,
          kind: 'plan-approval',
          title: 'Restart the web tier',
          planId: 'plan_1',
          persistence: 'session',
          steps: [{
            id: 's1',
            title: 'Check the error log',
            invocation: { capabilityId: 'terminal.execute', args: { command: 'tail log' } },
          }],
        }}
        onSubmit={() => {}}
        onDefer={() => {}}
      />
    </I18nProvider>,
  );
  assert.match(planMarkup, /Restart the web tier/);
  assert.match(planMarkup, /Check the error log/);
  assert.match(planMarkup, /terminal\.execute/);
  assert.match(planMarkup, /Submit decisions/);
  assert.match(planMarkup, /Answer later/);
});

test('select mode submits the stable option value plus an optional note', async () => {
  const payloads: InteractionCardSubmitPayload[] = [];
  const renderer = await mount(
    <InteractionCard
      request={{
        ...baseRequest,
        options: [
          { value: 'nginx', label: 'Nginx' },
          { value: 'redis', label: 'Redis' },
        ],
      }}
      allowNote
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  const radios = renderer.root.findAllByProps({ type: 'radio' });
  assert.deepEqual(radios.map((radio) => radio.props.value), ['nginx', 'redis']);
  assert.equal(radios[0].props.name, 'int-1:choice');

  const submit = findButton(renderer, 'ai.interaction.submit');
  assert.ok(submit);
  assert.equal(submit.props.disabled, true);

  await act(async () => {
    radios[0].props.onChange({ target: { checked: true } });
  });
  const noteInput = findInputByPlaceholder(renderer, 'ai.interaction.notePlaceholder');
  assert.ok(noteInput);
  await act(async () => {
    noteInput!.props.onChange({ target: { value: '  do it now  ' } });
  });

  assert.equal(submit.props.disabled, false);
  await act(async () => {
    submit.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(payloads, [{ value: 'nginx', note: 'do it now' }]);

  await act(async () => { renderer.unmount(); });
});

test('select mode allowOther free text replaces the radio choice', async () => {
  const payloads: InteractionCardSubmitPayload[] = [];
  const renderer = await mount(
    <InteractionCard
      request={{
        ...baseRequest,
        options: [{ value: 'nginx', label: 'Nginx' }],
        allowOther: true,
      }}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  const radio = renderer.root.findByProps({ type: 'radio' });
  await act(async () => {
    radio.props.onChange({ target: { checked: true } });
  });
  const otherInput = findInputByPlaceholder(renderer, 'ai.interaction.other');
  assert.ok(otherInput);
  await act(async () => {
    otherInput!.props.onChange({ target: { value: 'haproxy' } });
  });

  const submit = findButton(renderer, 'ai.interaction.submit');
  assert.ok(submit);
  assert.equal(submit.props.disabled, false);
  await act(async () => {
    submit.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(payloads, [{ value: 'haproxy' }]);

  await act(async () => { renderer.unmount(); });
});

test('multiselect mode collects checked values and appends other text', async () => {
  const payloads: InteractionCardSubmitPayload[] = [];
  const renderer = await mount(
    <InteractionCard
      request={{
        ...baseRequest,
        kind: 'multiselect',
        options: [
          { value: 'a', label: 'Alpha' },
          { value: 'b', label: 'Beta' },
          { value: 'c', label: 'Offline', disabled: true },
        ],
        allowOther: true,
      }}
      allowNote
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  const checkboxes = renderer.root.findAllByProps({ type: 'checkbox' });
  assert.equal(checkboxes.length, 3);
  assert.equal(checkboxes[2].props.disabled, true);

  await act(async () => {
    checkboxes[0].props.onChange({ target: { checked: true } });
  });
  await act(async () => {
    checkboxes[1].props.onChange({ target: { checked: true } });
  });
  await act(async () => {
    checkboxes[0].props.onChange({ target: { checked: false } });
  });
  const otherInput = findInputByPlaceholder(renderer, 'ai.interaction.other');
  await act(async () => {
    otherInput!.props.onChange({ target: { value: 'gamma' } });
  });

  const submit = findButton(renderer, 'ai.interaction.submit');
  assert.ok(submit);
  await act(async () => {
    submit.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(payloads, [{ value: ['b', 'gamma'] }]);

  await act(async () => { renderer.unmount(); });
});

test('questions mode keeps the option label as the wire value', async () => {
  const payloads: InteractionCardSubmitPayload[] = [];
  const renderer = await mount(
    <InteractionCard
      request={{
        ...baseRequest,
        source: 'codex-app-server',
        questions: [{
          id: 'q1',
          header: 'Service',
          question: 'Which service?',
          options: [{ label: 'nginx' }, { label: 'redis' }],
        }],
      }}
      onSubmit={(payload) => { payloads.push(payload); }}
      onSkip={() => {}}
    />,
  );

  const radios = renderer.root.findAllByProps({ type: 'radio' });
  assert.equal(radios.length, 2);
  assert.equal(radios[0].props.name, 'int-1:q1');
  await act(async () => {
    radios[1].props.onChange({ target: { checked: true } });
  });

  const submit = findButton(renderer, 'ai.interaction.submit');
  assert.ok(submit);
  assert.equal(submit.props.disabled, false);
  await act(async () => {
    submit.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(payloads, [{ answers: { q1: { answers: ['redis'] } } }]);

  await act(async () => { renderer.unmount(); });
});

test('form mode blocks until valid and submits the schema content', async () => {
  const payloads: InteractionCardSubmitPayload[] = [];
  const renderer = await mount(
    <InteractionCard
      request={{
        ...baseRequest,
        kind: 'form',
        schema: {
          type: 'object',
          properties: {
            service: { type: 'string', title: 'Service' },
            port: { type: 'integer', title: 'Port', minimum: 1 },
          },
          required: ['service', 'port'],
        },
      }}
      onSubmit={(payload) => { payloads.push(payload); }}
    />,
  );

  const submit = findButton(renderer, 'ai.interaction.submit');
  assert.ok(submit);
  assert.equal(submit.props.disabled, true);

  const textInput = renderer.root.findByProps({ type: 'text' });
  const numberInput = renderer.root.findByProps({ type: 'number' });
  await act(async () => {
    textInput.props.onChange({ target: { value: 'nginx' } });
    numberInput.props.onChange({ target: { value: '8080' } });
  });

  assert.equal(submit.props.disabled, false);
  await act(async () => {
    submit.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(payloads, [{ value: { service: 'nginx', port: 8080 } }]);

  await act(async () => { renderer.unmount(); });
});

test('skip and defer buttons report their statuses', async () => {
  const actions: string[] = [];
  const renderer = await mount(
    <InteractionCard
      request={{ ...baseRequest, options: [{ value: 'a', label: 'A' }], allowDefer: true }}
      onSubmit={() => {}}
      onSkip={() => { actions.push('skip'); }}
      onDefer={() => { actions.push('defer'); }}
    />,
  );

  const skip = findButton(renderer, 'ai.interaction.skip');
  assert.ok(skip);
  await act(async () => {
    skip.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(actions, ['skip']);
  await act(async () => { renderer.unmount(); });

  const deferredRenderer = await mount(
    <InteractionCard
      request={{ ...baseRequest, options: [{ value: 'a', label: 'A' }], allowDefer: true }}
      onSubmit={() => {}}
      onDefer={() => { actions.push('defer'); }}
    />,
  );
  const defer = findButton(deferredRenderer, 'ai.interaction.defer');
  assert.ok(defer);
  await act(async () => {
    defer.props.onClick();
    await Promise.resolve();
  });
  assert.deepEqual(actions, ['skip', 'defer']);
  await act(async () => { deferredRenderer.unmount(); });
});

test('a rejected submit renders inline and keeps the card alive', async () => {
  const renderer = await mount(
    <InteractionCard
      request={{ ...baseRequest, options: [{ value: 'a', label: 'A' }] }}
      onSubmit={async () => { throw new Error('ipc failed'); }}
    />,
  );

  const radio = renderer.root.findByProps({ type: 'radio' });
  await act(async () => {
    radio.props.onChange({ target: { checked: true } });
  });
  const submit = findButton(renderer, 'ai.interaction.submit');
  assert.ok(submit);
  await act(async () => {
    submit.props.onClick();
    await Promise.resolve();
  });

  const errorLine = renderer.root
    .findAllByType('p')
    .find((line) => line.children.join('') === 'ipc failed');
  assert.ok(errorLine, 'expected the rejection message to render inline');
  assert.equal(submit.props.disabled, false);

  await act(async () => { renderer.unmount(); });
});
