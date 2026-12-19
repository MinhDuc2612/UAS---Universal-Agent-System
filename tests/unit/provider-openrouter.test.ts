import { afterEach, describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { OpenRouterAdapter } from '../../src/intelligence/providers/openrouter.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { buildProviderRouter } from '../../src/runtime/factory.js';
import { checkKey } from '../../src/runtime/provider-settings.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const models = (): Response =>
  jsonResponse({
    data: [
      {
        id: 'anthropic/claude-sonnet-4.5',
        name: 'Claude Sonnet 4.5',
        context_length: 200000,
        pricing: { prompt: '0.000003', completion: '0.000015' },
      },
      { id: 'openrouter/auto', name: 'Auto', pricing: { prompt: '-1', completion: '-1' } },
    ],
  });
const completion = (): Response =>
  jsonResponse({
    id: 'c1',
    model: 'x',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 2000 },
  });
const ask = (model: string): ChatRequest => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
});
const SONNET = 'openrouter/anthropic/claude-sonnet-4.5';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('OpenRouter provider', () => {
  it('lists prefixed models, sends the bare model with the key, counts cost from its prices', async () => {
    const { fetch, calls } = mockFetch([models(), completion()]);
    const openrouter = new OpenRouterAdapter({ key: async () => 'sk-or-1', fetch });
    const router = new ModelRouter({ rules: [{ match: 'openrouter/', provider: 'openrouter' }] }).register(openrouter);
    await router.chat(ask(SONNET));

    expect(calls.map((c) => c.url)).toEqual([
      'https://openrouter.ai/api/v1/models',
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
    expect(calls[1]?.init?.headers?.authorization).toBe('Bearer sk-or-1');
    expect(callBody(calls[1]!)['model']).toBe('anthropic/claude-sonnet-4.5');
    expect(router.costs[0]?.costUsd).toBeCloseTo((1000 * 3 + 2000 * 15) / 1_000_000);
    expect((await openrouter.listModels()).map((m) => m.id)).toEqual([SONNET, 'openrouter/openrouter/auto']);
    expect(openrouter.price('openrouter/openrouter/auto')).toBeUndefined(); // a dynamic price is not guessed
    expect(JSON.stringify(openrouter)).not.toContain('sk-or-1');
  });

  it('a base URL that ends in /v1 still fetches /api/v1/models and counts cost', async () => {
    const { fetch, calls } = mockFetch([models(), completion()]);
    const openrouter = new OpenRouterAdapter({
      key: async () => 'sk-or-1',
      fetch,
      baseUrl: 'https://openrouter.ai/api/v1',
    });
    const router = new ModelRouter({ rules: [{ match: 'openrouter/', provider: 'openrouter' }] }).register(openrouter);
    await router.chat(ask(SONNET));
    expect(calls.map((c) => c.url)).toEqual([
      'https://openrouter.ai/api/v1/models',
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
    expect(router.costs[0]?.costUsd).toBeGreaterThan(0);
  });

  it('an empty price string is no price, not free', async () => {
    const { fetch } = mockFetch([
      jsonResponse({
        data: [{ id: 'vendor/blank', pricing: { prompt: '', completion: '' } }],
      }),
    ]);
    const openrouter = new OpenRouterAdapter({ key: async () => 'sk-or-1', fetch });
    await openrouter.listModels();
    expect(openrouter.price('openrouter/vendor/blank')).toBeUndefined();
  });

  it('asks for usage in streams and counts it', async () => {
    const { fetch, calls } = mockFetch([
      models(),
      sseResponse([
        `data: ${JSON.stringify({ id: 's', model: 'x', choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] })}`,
        `data: ${JSON.stringify({ id: 's', model: 'x', choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } })}`,
        'data: [DONE]',
      ]),
    ]);
    const events: StreamEvent[] = [];
    for await (const e of new OpenRouterAdapter({ key: async () => 'sk-or-1', fetch }).chatStream(ask(SONNET))) {
      events.push(e);
    }
    expect(callBody(calls[1]!)['stream_options']).toEqual({ include_usage: true });
    expect(events.at(-1)).toMatchObject({ type: 'done', response: { usage: { inputTokens: 10, outputTokens: 20 } } });
  });

  it('without a key: a clear error and no request leaves', async () => {
    const { fetch, calls } = mockFetch([]);
    const openrouter = new OpenRouterAdapter({ key: async () => undefined, fetch });
    await expect(openrouter.chat(ask('openrouter/x'))).rejects.toMatchObject({
      code: 'auth',
      message: expect.stringContaining('uas auth login openrouter'),
    });
    expect(calls).toHaveLength(0);
  });

  it('factory: off by default; when on, the shell key wins over the keychain key', async () => {
    expect(buildProviderRouter(UasConfigSchema.parse({})).providerIds).not.toContain('openrouter');
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(`${url} ${init?.headers?.authorization ?? ''}`);
      return url.endsWith('/v1/models') ? models() : completion();
    });
    const store = new MemoryTokenStore();
    await store.set('openrouter', { accessToken: 'sk-or-keychain' });
    const config = UasConfigSchema.parse({ providers: { openrouter: { enabled: true } } });

    await buildProviderRouter(config, undefined, { tokenStore: store }).chat(ask(SONNET));
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-shell');
    await buildProviderRouter(config, undefined, { tokenStore: store }).chat(ask(SONNET));
    expect(seen.filter((s) => s.includes('/chat/completions'))).toEqual([
      'https://openrouter.ai/api/v1/chat/completions Bearer sk-or-keychain',
      'https://openrouter.ai/api/v1/chat/completions Bearer sk-or-shell',
    ]);
  });

  it('checks a pasted key against /v1/key (the model list is public)', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ data: {} })]);
    expect(await checkKey('openrouter', 'sk-or-1', 'https://openrouter.ai/api', fetch)).toEqual({ works: true });
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/key');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer sk-or-1');
  });
});
