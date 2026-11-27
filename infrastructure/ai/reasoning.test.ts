import test from 'node:test';
import assert from 'node:assert/strict';
import type { SharedV4ProviderOptions } from '@ai-sdk/provider';

import {
  applyResponsesApiStatelessStoreOption,
  buildAgentReasoningProviderOptions,
  agentReasoningLevelsForSelection,
  estimateReasoningOutputReserve,
  openaiModelLikelySupportsReasoning,
  openaiModelSupportsNoneReasoning,
  resolveEffectiveAgentReasoningEffort,
  resolveVisibleAgentThinkingLevel,
} from './reasoning';

test('resolveEffectiveAgentReasoningEffort prefers the composer chip over the provider default', () => {
  assert.equal(resolveEffectiveAgentReasoningEffort('low', 'high'), 'low');
  assert.equal(resolveEffectiveAgentReasoningEffort('off', 'high'), 'off');
});

test('resolveEffectiveAgentReasoningEffort falls back to the provider default', () => {
  assert.equal(resolveEffectiveAgentReasoningEffort(undefined, 'high'), 'high');
  assert.equal(resolveEffectiveAgentReasoningEffort(null, ' high '), 'high');
  assert.equal(resolveEffectiveAgentReasoningEffort('', 'HIGH'), 'high');
});

test('resolveEffectiveAgentReasoningEffort drops blank or default provider values', () => {
  assert.equal(resolveEffectiveAgentReasoningEffort(undefined, undefined), undefined);
  assert.equal(resolveEffectiveAgentReasoningEffort(undefined, ''), undefined);
  assert.equal(resolveEffectiveAgentReasoningEffort(undefined, 'default'), undefined);
  assert.equal(resolveEffectiveAgentReasoningEffort(undefined, '  '), undefined);
});

test('buildAgentReasoningProviderOptions is omitted when effort is off', () => {
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'off'),
    undefined,
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, undefined),
    undefined,
  );
});

test('buildAgentReasoningProviderOptions maps OpenAI-compatible effort', () => {
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'deepseek' }, 'high'),
    { openai: { reasoningEffort: 'high' } },
  );
});

test('buildAgentReasoningProviderOptions omits reasoningEffort for non-reasoning OpenAI models', () => {
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'high', 'gpt-4o'),
    undefined,
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'high', 'gpt-5.5'),
    { openai: { reasoningEffort: 'high' } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'off', 'o3-mini'),
    { openai: { reasoningEffort: 'low' } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'off', 'gpt-5'),
    { openai: { reasoningEffort: 'minimal' } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'off', 'gpt-5.5'),
    { openai: { reasoningEffort: 'none' } },
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, undefined, 'gpt-5.5'),
    undefined,
  );
  assert.equal(openaiModelSupportsNoneReasoning('o4-mini'), false);
  assert.equal(openaiModelSupportsNoneReasoning('gpt-5.1-codex'), true);
  assert.equal(openaiModelSupportsNoneReasoning('gpt-5.1-chat-latest'), false);
});

test('agentReasoningLevelsForSelection hides the chip unless the model can take effort', () => {
  assert.equal(openaiModelLikelySupportsReasoning('gpt-4o'), false);
  assert.equal(openaiModelLikelySupportsReasoning('gpt-5-chat-latest'), false);
  assert.equal(openaiModelLikelySupportsReasoning('gpt-5.1-chat-latest'), false);
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'high', 'gpt-5-chat-latest'),
    undefined,
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'off', 'gpt-5.1-chat-latest'),
    undefined,
  );
  assert.equal(openaiModelLikelySupportsReasoning('gpt-5.5'), true);
  assert.deepEqual(agentReasoningLevelsForSelection({ providerId: 'openai' }, 'gpt-4o'), []);
  assert.ok(agentReasoningLevelsForSelection({ providerId: 'openai' }, 'gpt-5.5').includes('high'));
  assert.ok(agentReasoningLevelsForSelection({ providerId: 'openai' }, 'gpt-5.5').includes('off'));
  assert.equal(
    agentReasoningLevelsForSelection({ providerId: 'openai' }, 'gpt-5.5'),
    agentReasoningLevelsForSelection({ providerId: 'openai' }, 'gpt-5.6'),
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'openai' }, 'gpt-5'),
    ['minimal', 'low', 'medium', 'high'],
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'openai' }, 'o3-mini'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-1.5-flash'), []);
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3-flash'),
    ['minimal', 'low', 'medium', 'high'],
  );
  assert.ok(agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3-flash').includes('minimal'));
  assert.ok(!agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3-flash').includes('off'));
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3.7-flash'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3.1-flash-lite-image'),
    ['minimal', 'high'],
  );
  assert.ok(agentReasoningLevelsForSelection({ providerId: 'anthropic' }, 'claude-opus-4-6').includes('high'));
  assert.ok(agentReasoningLevelsForSelection({ providerId: 'anthropic' }, 'claude-sonnet-5').includes('high'));
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'anthropic' }, 'claude-fable-5'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'anthropic' }, 'claude-3-haiku-20240307'),
    [],
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'high', 'claude-3-haiku-20240307'),
    undefined,
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3-pro'),
    ['low', 'high'],
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-3.1-pro-preview'),
    ['low', 'medium', 'high'],
  );
  assert.deepEqual(
    agentReasoningLevelsForSelection({ providerId: 'google' }, 'gemini-2.5-pro'),
    ['low', 'medium', 'high'],
  );
});

test('resolveVisibleAgentThinkingLevel drops stale levels after a model switch', () => {
  assert.equal(
    resolveVisibleAgentThinkingLevel(['low', 'medium', 'high'], 'minimal'),
    'low',
  );
  assert.equal(
    resolveVisibleAgentThinkingLevel(['minimal', 'low', 'medium', 'high'], 'off'),
    'minimal',
  );
  assert.equal(
    resolveVisibleAgentThinkingLevel(['off', 'low', 'medium', 'high'], 'high'),
    'high',
  );
  assert.equal(
    resolveVisibleAgentThinkingLevel(['low', 'high'], 'medium'),
    'high',
  );
  assert.equal(
    resolveVisibleAgentThinkingLevel(['low', 'medium', 'high'], 'off'),
    'low',
  );
});

test('estimateReasoningOutputReserve folds thinking budgets into the output reserve', () => {
  assert.equal(estimateReasoningOutputReserve(undefined), 0);
  assert.equal(
    estimateReasoningOutputReserve(
      buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'high', 'claude-sonnet-4-5'),
    ),
    20_000,
  );
  assert.equal(
    estimateReasoningOutputReserve(
      buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'medium', 'claude-3-7-sonnet-20250219'),
    ),
    10_000,
  );
  assert.equal(
    estimateReasoningOutputReserve(
      buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'high', 'claude-opus-4-6'),
    ),
    0,
  );
  assert.equal(
    estimateReasoningOutputReserve(
      buildAgentReasoningProviderOptions({ providerId: 'google' }, 'high', 'gemini-2.5-pro'),
    ),
    16_384,
  );
  assert.equal(
    estimateReasoningOutputReserve(
      buildAgentReasoningProviderOptions({ providerId: 'openai' }, 'high', 'gpt-5.5'),
    ),
    0,
  );
});

test('buildAgentReasoningProviderOptions maps Anthropic thinking budgets', () => {
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'medium'),
    { anthropic: { thinking: { type: 'enabled', budgetTokens: 10_000 } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'medium', 'claude-sonnet-4-5'),
    { anthropic: { thinking: { type: 'enabled', budgetTokens: 10_000 } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'high', 'claude-opus-4-20250514'),
    { anthropic: { thinking: { type: 'enabled', budgetTokens: 20_000 } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'high', 'claude-opus-4-6'),
    { anthropic: { thinking: { type: 'adaptive' }, effort: 'high' } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'low', 'claude-sonnet-5'),
    { anthropic: { thinking: { type: 'adaptive' }, effort: 'low' } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'off', 'claude-sonnet-5'),
    { anthropic: { thinking: { type: 'disabled' } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'off', 'claude-fable-5'),
    { anthropic: { thinking: { type: 'adaptive' }, effort: 'low' } },
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'anthropic' }, 'off', 'claude-sonnet-4-5'),
    undefined,
  );
});

test('buildAgentReasoningProviderOptions respects an explicit style override', () => {
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'custom' as const, style: 'openai' }, 'low'),
    { openai: { reasoningEffort: 'low' } },
  );
});

test('buildAgentReasoningProviderOptions maps Gemini thinking levels', () => {
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'high', 'gemini-3-pro'),
    { google: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'off', 'gemini-3-pro'),
    { google: { thinkingConfig: { thinkingLevel: 'low', includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'medium', 'gemini-3-pro'),
    { google: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'medium', 'gemini-3.1-pro-preview'),
    { google: { thinkingConfig: { thinkingLevel: 'medium', includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'off', 'gemini-3-flash'),
    { google: { thinkingConfig: { thinkingLevel: 'minimal', includeThoughts: false } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'minimal', 'gemini-3.7-flash'),
    { google: { thinkingConfig: { thinkingLevel: 'low', includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'off', 'gemini-3.7-flash'),
    { google: { thinkingConfig: { thinkingLevel: 'low', includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'low', 'gemini-3.1-flash-lite-image'),
    { google: { thinkingConfig: { thinkingLevel: 'high', includeThoughts: true } } },
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, undefined, 'gemini-3-flash'),
    undefined,
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'high', 'gemini-2.5-pro'),
    { google: { thinkingConfig: { thinkingBudget: 16_384, includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'off', 'gemini-2.5-pro'),
    { google: { thinkingConfig: { thinkingBudget: 1_024, includeThoughts: true } } },
  );
  assert.deepEqual(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'off', 'gemini-2.5-flash'),
    { google: { thinkingConfig: { thinkingBudget: 0, includeThoughts: false } } },
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, undefined, 'gemini-2.5-flash'),
    undefined,
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'high'),
    undefined,
  );
  assert.equal(
    buildAgentReasoningProviderOptions({ providerId: 'google' }, 'high', 'gemini-1.5-flash'),
    undefined,
  );
});

test('applyResponsesApiStatelessStoreOption sets store:false for OpenAI Responses providers', () => {
  const responsesProvider = { providerId: 'openai' as const, openaiApi: 'responses' as const };
  assert.deepEqual(
    applyResponsesApiStatelessStoreOption(responsesProvider, { openai: { reasoningEffort: 'high' } }),
    { openai: { reasoningEffort: 'high', store: false, include: ['reasoning.encrypted_content'] } },
  );
  // Even with no reasoning options, Responses turns stay stateless
  // and request replayable (encrypted) reasoning.
  assert.deepEqual(
    applyResponsesApiStatelessStoreOption(responsesProvider, undefined),
    { openai: { store: false, include: ['reasoning.encrypted_content'] } },
  );
});

test('applyResponsesApiStatelessStoreOption is a no-op for Chat Completions and other styles', () => {
  assert.deepEqual(
    applyResponsesApiStatelessStoreOption({ providerId: 'openai' as const }, { openai: { reasoningEffort: 'high' } }),
    { openai: { reasoningEffort: 'high' } },
  );
  const chatProvider = { providerId: 'openai' as const, openaiApi: 'chat' as const };
  assert.deepEqual(
    applyResponsesApiStatelessStoreOption(chatProvider, { openai: { reasoningEffort: 'low' } }),
    { openai: { reasoningEffort: 'low' } },
  );
  const anthropicProvider = { providerId: 'openai' as const, openaiApi: 'responses' as const, style: 'anthropic' as const };
  assert.deepEqual(
    applyResponsesApiStatelessStoreOption(anthropicProvider, { anthropic: { thinking: { type: 'adaptive' } } }),
    { anthropic: { thinking: { type: 'adaptive' } } },
  );
  assert.equal(applyResponsesApiStatelessStoreOption(undefined, undefined), undefined);
});

test('applyResponsesApiStatelessStoreOption always requests encrypted reasoning on stateless Responses turns', () => {
  const responsesProvider = { providerId: 'custom' as const, openaiApi: 'responses' as const };
  // Every stateless Responses turn gets the include, covering known reasoner
  // IDs (`deepseek-r1`, `gpt-oss-120b`, `grok-4`, `o3`, `gpt-5.1`) as before,
  // always-thinking relay models whose IDs match no classifier (e.g.
  // DeepSeek's default `deepseek-v4-flash`), and plain chat models — for the
  // latter the include is a no-op (no reasoning items to encrypt).
  assert.deepEqual(
    applyResponsesApiStatelessStoreOption(responsesProvider, undefined),
    { openai: { store: false, include: ['reasoning.encrypted_content'] } },
    'deepseek-v4-flash',
  );
});

test('explicit provider effort exposes controls for a custom OpenAI model', () => {
  const provider = { providerId: 'custom' as const, style: 'openai' as const, advancedParams: { reasoningEffort: 'low' } };
  assert.deepEqual(agentReasoningLevelsForSelection(provider, 'relay-model'), ['low', 'medium', 'high']);
  assert.deepEqual(agentReasoningLevelsForSelection({ ...provider, advancedParams: {} }, 'relay-model'), []);
});

test('custom model requests send explicit effort for Chat and Responses and omit it by default', async () => {
  const { createOpenAI } = await import('@ai-sdk/openai');
  for (const api of ['chat', 'responses'] as const) {
    for (const [chip, fallback, expected] of [
      [undefined, 'high', 'high'],
      ['low', 'high', 'low'],
      ['', 'high', 'high'],
      [undefined, undefined, undefined],
      [undefined, 'default', undefined],
    ] as const) {
      let body: Record<string, unknown> | undefined;
      const openai = createOpenAI({ apiKey: 'test', fetch: async (_url, init) => {
        body = JSON.parse(String(init?.body));
        throw new Error('captured request');
      } });
      const provider = { providerId: 'custom' as const, style: 'openai' as const, openaiApi: api, advancedParams: { reasoningEffort: fallback } };
      const options = buildAgentReasoningProviderOptions(provider, resolveEffectiveAgentReasoningEffort(chip, fallback), 'relay-model');
      await assert.rejects(async () => await openai[api]('relay-model').doGenerate({
        prompt: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
        providerOptions: options as SharedV4ProviderOptions,
        temperature: 0.4,
        topP: 0.8,
      }), /captured request/);
      assert.ok(body);
      if (api === 'chat') {
        assert.equal(body.temperature, 0.4);
        assert.equal(body.top_p, 0.8);
      }
      assert.equal(api === 'chat' ? body.reasoning_effort : (body.reasoning as { effort?: string } | undefined)?.effort, expected);
      if (!expected) assert.equal(body.reasoning, undefined);
    }
  }
});


test('provider defaults do not enable reasoning on known unsupported OpenAI models', () => {
  for (const openaiApi of ['chat', 'responses'] as const) {
    const provider = { providerId: 'custom' as const, style: 'openai' as const, openaiApi, advancedParams: { reasoningEffort: 'high' } };
    for (const model of ['gpt-4o', 'chatgpt-4o-latest', 'gpt-4o-mini', 'gpt-4.1', 'gpt-4-turbo', 'gpt-3.5-turbo', 'openai/gpt-4o', 'gpt-5-chat-latest']) {
      assert.equal(buildAgentReasoningProviderOptions(provider, 'high', model), undefined, model);
      assert.deepEqual(agentReasoningLevelsForSelection(provider, model), [], model);
    }
  }
});


test('built-in providers retain capability checks when a default is configured', () => {
  const provider = { providerId: 'deepseek' as const, advancedParams: { reasoningEffort: 'high' } };
  assert.equal(buildAgentReasoningProviderOptions(provider, 'high', 'deepseek-chat'), undefined);
  assert.deepEqual(agentReasoningLevelsForSelection(provider, 'deepseek-chat'), []);
  assert.deepEqual(buildAgentReasoningProviderOptions(provider, 'high', 'deepseek-reasoner'), { openai: { reasoningEffort: 'high' } });
});
