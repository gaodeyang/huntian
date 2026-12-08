import test from 'node:test';
import assert from 'node:assert/strict';

import { resolveAgentProviderSelection } from './agentModelSelection';
import type { ProviderConfig } from '../../infrastructure/ai/types';

function provider(id: string, overrides: Partial<ProviderConfig> = {}): ProviderConfig {
  return {
    id,
    providerId: 'custom',
    name: id,
    enabled: true,
    ...overrides,
  };
}

const minimax = provider('provider_minimax');
const openai = provider('provider_openai', { defaultModel: 'gpt-5' });

test('the agent provider override wins over the active provider', () => {
  const selection = resolveAgentProviderSelection({
    providers: [minimax, openai],
    activeProviderId: 'provider_openai',
    activeModelId: 'gpt-5',
    agentProviderMap: { huntian: 'provider_minimax' },
    agentModelMap: { huntian: 'MiniMax-M3' },
    agentId: 'huntian',
  });
  assert.equal(selection.provider?.id, 'provider_minimax');
  assert.equal(selection.modelId, 'MiniMax-M3');
});

test('the agent model wins over the overridden provider default', () => {
  const selection = resolveAgentProviderSelection({
    providers: [provider('provider_minimax', { defaultModel: 'provider-default' })],
    activeProviderId: 'provider_minimax',
    activeModelId: '',
    agentProviderMap: { huntian: 'provider_minimax' },
    agentModelMap: { huntian: 'MiniMax-M3' },
    agentId: 'huntian',
  });
  assert.equal(selection.modelId, 'MiniMax-M3');
});

test('the provider default wins when the agent has no model of its own', () => {
  const selection = resolveAgentProviderSelection({
    providers: [provider('provider_minimax', { defaultModel: 'provider-default' })],
    activeProviderId: 'provider_minimax',
    activeModelId: '',
    agentProviderMap: { huntian: 'provider_minimax' },
    agentModelMap: {},
    agentId: 'huntian',
  });
  assert.equal(selection.modelId, 'provider-default');
});

test('without an override the provider default wins over the active model', () => {
  const selection = resolveAgentProviderSelection({
    providers: [openai],
    activeProviderId: 'provider_openai',
    activeModelId: 'active-model',
    agentProviderMap: {},
    agentModelMap: {},
    agentId: 'huntian',
  });
  assert.equal(selection.provider?.id, 'provider_openai');
  assert.equal(selection.modelId, 'gpt-5');
});

test('without a provider default the active model is used', () => {
  const selection = resolveAgentProviderSelection({
    providers: [minimax],
    activeProviderId: 'provider_minimax',
    activeModelId: 'active-model',
    agentProviderMap: {},
    agentModelMap: {},
    agentId: 'huntian',
  });
  assert.equal(selection.modelId, 'active-model');
});

test('an override pointing at a removed provider falls back to the active one', () => {
  const selection = resolveAgentProviderSelection({
    providers: [openai],
    activeProviderId: 'provider_openai',
    activeModelId: '',
    agentProviderMap: { huntian: 'provider_gone' },
    agentModelMap: { huntian: 'MiniMax-M3' },
    agentId: 'huntian',
  });
  assert.equal(selection.provider?.id, 'provider_openai');
  assert.equal(selection.modelId, 'gpt-5');
});

test('nothing configured yields no provider and no model', () => {
  const selection = resolveAgentProviderSelection({
    providers: [],
    activeProviderId: '',
    activeModelId: '',
    agentProviderMap: {},
    agentModelMap: {},
    agentId: 'huntian',
  });
  assert.equal(selection.provider, undefined);
  assert.equal(selection.modelId, '');
});
