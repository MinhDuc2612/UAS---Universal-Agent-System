/**
 * UAS — Provider auth interface tests (IN-014).
 *
 * Verifies the pluggable `ProviderAuth` contract + the P0 API-key method:
 * - `ApiKeyAuth` produces the correct wire headers (x-api-key vs Bearer).
 * - Providers source their credential from a `ProviderAuth` when provided,
 *   and fall back to the legacy `apiKey` field for back-compat.
 * - A 3rd-party `ProviderAuth` implementation plugs in with no core changes
 *   (the extensibility seam for P1 subscription adapters, IN-015).
 * - Local-first (Ollama) is unaffected: `NoAuth` contributes no headers.
 *
 * NO network, NO live keys — all HTTP is mocked via the injectable `FetchFn`.
 */
import { describe, expect, it } from 'vitest';
import { ApiKeyAuth, NoAuth, apiKeyAuth, type ProviderAuth } from '../../src/intelligence/providers/auth.js';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { jsonResponse, mockFetch, ndjsonResponse } from './provider-mocks.js';

const req: ChatRequest = {
  model: 'claude-sonnet-4-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
};

function anthropicOk() {
  return jsonResponse({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

function openaiOk() {
  return jsonResponse({
    id: 'cmpl_1',
    model: 'gpt-4o',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });
}

function ollamaOk() {
  return ndjsonResponse([{ model: 'llama3.1:8b', message: { role: 'assistant', content: 'hi' }, done: true }]);
}

describe('ApiKeyAuth (IN-014, P0 method)', () => {
  it('kind is apiKey', () => {
    expect(new ApiKeyAuth('k').kind).toBe('apiKey');
  });

  it('sends a raw key in a custom header (Anthropic x-api-key)', () => {
    expect(new ApiKeyAuth('sk-ant', 'x-api-key').headers()).toEqual({ 'x-api-key': 'sk-ant' });
  });

  it('sends a Bearer key in the authorization header by default (OpenAI)', () => {
    expect(new ApiKeyAuth('sk-oai').headers()).toEqual({ authorization: 'Bearer sk-oai' });
  });

  it('lowercases the header name', () => {
    expect(new ApiKeyAuth('k', 'X-Custom-Header').headers()).toEqual({ 'x-custom-header': 'k' });
  });
});

describe('NoAuth + apiKeyAuth helper', () => {
  it('NoAuth contributes no headers and has kind none', () => {
    const no = new NoAuth();
    expect(no.kind).toBe('none');
    expect(no.headers()).toEqual({});
  });

  it('apiKeyAuth returns NoAuth for empty/undefined keys', () => {
    expect(apiKeyAuth(undefined)).toBeInstanceOf(NoAuth);
    expect(apiKeyAuth('')).toBeInstanceOf(NoAuth);
  });

  it('apiKeyAuth returns an ApiKeyAuth for a non-empty key', () => {
    const a = apiKeyAuth('k', 'x-api-key');
    expect(a).toBeInstanceOf(ApiKeyAuth);
    expect(a.headers()).toEqual({ 'x-api-key': 'k' });
  });
});

describe('Provider retrofit: auth is sourced from ProviderAuth', () => {
  it('Anthropic uses a provided ProviderAuth header', async () => {
    const { fetch, calls } = mockFetch([anthropicOk()]);
    const adapter = new AnthropicAdapter({ auth: new ApiKeyAuth('auth-key', 'x-api-key'), fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.['x-api-key']).toBe('auth-key');
  });

  it('Anthropic back-compat: legacy apiKey still produces x-api-key', async () => {
    const { fetch, calls } = mockFetch([anthropicOk()]);
    const adapter = new AnthropicAdapter({ apiKey: 'legacy-key', fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.['x-api-key']).toBe('legacy-key');
  });

  it('OpenAI uses a provided ProviderAuth header (Bearer)', async () => {
    const { fetch, calls } = mockFetch([openaiOk()]);
    const adapter = new OpenAIAdapter({ auth: new ApiKeyAuth('oai-auth'), fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer oai-auth');
  });

  it('OpenAI back-compat: legacy apiKey still produces Bearer', async () => {
    const { fetch, calls } = mockFetch([openaiOk()]);
    const adapter = new OpenAIAdapter({ apiKey: 'oai-legacy', fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer oai-legacy');
  });

  it('OpenAI with no auth sends no authorization header (local-first)', async () => {
    const { fetch, calls } = mockFetch([openaiOk()]);
    const adapter = new OpenAIAdapter({ fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.authorization).toBeUndefined();
  });

  it('Ollama defaults to NoAuth (no auth headers) offline', async () => {
    const { fetch, calls } = mockFetch([ollamaOk()]);
    const adapter = new OllamaAdapter({ fetch });
    await adapter.chat(req);
    const headers = calls[0]?.init?.headers;
    expect(headers?.['content-type']).toBe('application/json');
    expect(headers?.authorization).toBeUndefined();
    expect(headers?.['x-api-key']).toBeUndefined();
  });

  it('Ollama accepts a ProviderAuth for completeness', async () => {
    const { fetch, calls } = mockFetch([ollamaOk()]);
    const adapter = new OllamaAdapter({ auth: new ApiKeyAuth('proxy-key', 'x-api-key'), fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.['x-api-key']).toBe('proxy-key');
  });
});

describe('3rd-party extensibility (IN-014 acceptance: no core changes)', () => {
  // A stand-in for a P1 subscription adapter (IN-015): an independent
  // ProviderAuth implementation the core does not know about.
  class FakeSubscriptionAuth implements ProviderAuth {
    readonly kind = 'subscription' as const;
    constructor(private readonly token: string) {}
    headers(): Record<string, string> {
      return { authorization: `Bearer ${this.token}` };
    }
  }

  it('a custom ProviderAuth plugs into Anthropic with no core changes', async () => {
    const { fetch, calls } = mockFetch([anthropicOk()]);
    const adapter = new AnthropicAdapter({ auth: new FakeSubscriptionAuth('sub-token'), fetch });
    await adapter.chat(req);
    // The subscription adapter's header wins; no x-api-key is sent.
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer sub-token');
    expect(calls[0]?.init?.headers?.['x-api-key']).toBeUndefined();
  });

  it('a custom ProviderAuth plugs into OpenAI with no core changes', async () => {
    const { fetch, calls } = mockFetch([openaiOk()]);
    const adapter = new OpenAIAdapter({ auth: new FakeSubscriptionAuth('sub-token'), fetch });
    await adapter.chat(req);
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer sub-token');
  });
});
