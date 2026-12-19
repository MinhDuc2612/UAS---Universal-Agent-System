import { afterEach, describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { BUILTIN_SUBSCRIPTIONS, disabledReason } from '../../src/intelligence/providers/subscription.js';
import { buildProviderRouter } from '../../src/runtime/factory.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { jsonResponse, sseResponse } from './provider-mocks.js';

const ask = (model: string): ChatRequest => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
});
const completed = (): Response =>
  sseResponse([
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1 } } })}`,
  ]);
const chatCompletion = (): Response =>
  jsonResponse({
    id: 'c',
    model: 'gpt-5.5',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('ChatGPT plan', () => {
  it('is unlocked and uses OpenAI self-registration', () => {
    const chatgpt = BUILTIN_SUBSCRIPTIONS.find((p) => p.id === 'chatgpt')!;
    expect(disabledReason(chatgpt)).toBeUndefined();
    expect(chatgpt.oauth).toMatchObject({
      clientId: 'dynamic_agent_client',
      authorizeUrl: 'https://auth.openai.com/api/accounts/authorize',
      tokenUrl: 'https://auth.openai.com/api/accounts/oauth/token',
      discoveryUrl: 'https://auth.openai.com/.well-known/openid-configuration',
      callbackPath: '/auth/callback',
      extraParams: { resource: 'https://api.openai.com/v1' },
      registration: 'dynamic',
    });
    expect(chatgpt.oauth?.scopes).toEqual([
      'openid',
      'profile',
      'email',
      'offline_access',
      'resource.invoke',
      'chatgpt.tokens.use.direct',
    ]);
  });

  it('chatgpt/<model> goes to the plan with the bare model; a bare gpt-* still goes to the OpenAI key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const seen: Array<[string, unknown]> = [];
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      seen.push([url, (JSON.parse(init?.body ?? '{}') as { model?: unknown }).model]);
      return url.endsWith('/v1/responses') ? completed() : chatCompletion();
    });
    const store = new MemoryTokenStore();
    await store.set('chatgpt', { accessToken: 'plan-token', clientId: 'oaiapp_1' });
    const config = UasConfigSchema.parse({ providers: { chatgpt: { enabled: true }, openai: { enabled: true } } });
    const router = buildProviderRouter(config, undefined, { tokenStore: store });

    await router.chat(ask('chatgpt/gpt-5.5'));
    await router.chat(ask('gpt-5.5'));
    expect(seen).toEqual([
      ['https://api.openai.com/v1/responses', 'gpt-5.5'],
      ['https://api.openai.com/v1/chat/completions', 'gpt-5.5'],
    ]);
    expect(router.costs.map((c) => [c.provider, c.costUsd])).toEqual([
      ['chatgpt', 0],
      ['openai', 0],
    ]);
  });

  it('lists plan models with the chatgpt/ prefix', async () => {
    vi.stubGlobal('fetch', async () =>
      jsonResponse({ data: [{ id: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list' }] })
    );
    const store = new MemoryTokenStore();
    await store.set('chatgpt', { accessToken: 'plan-token' });
    const config = UasConfigSchema.parse({ providers: { chatgpt: { enabled: true } } });
    const models = await buildProviderRouter(config, undefined, { tokenStore: store }).listModels();
    expect(models).toMatchObject([{ id: 'chatgpt/gpt-5.5', name: 'GPT-5.5', provider: 'chatgpt' }]);
  });
});
