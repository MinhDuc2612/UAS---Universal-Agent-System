/**
 * UAS — Custom endpoint adapter tests (IN-006).
 *
 * All mocked-HTTP: no network, no live keys. Verifies that a user-configured
 * OpenAI-compatible endpoint works with auth + model mapping, and that model
 * discovery hits the endpoint's /v1/models with an offline cache fallback.
 */
import { describe, it, expect } from 'vitest';
import { CustomEndpointAdapter } from '../../src/intelligence/providers/custom.js';
import { jsonResponse, sseResponse, mockFetch, callBody, type RecordedCall } from './provider-mocks.js';

function openaiChatResponse(model: string): unknown {
  return {
    id: 'cmpl-1',
    model,
    choices: [{ message: { role: 'assistant', content: 'Hello from endpoint' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 4, completion_tokens: 6 },
  };
}

describe('CustomEndpointAdapter', () => {
  it('has a configurable id and name (defaults to "custom")', () => {
    expect(new CustomEndpointAdapter().id).toBe('custom');
    expect(new CustomEndpointAdapter().name).toBe('Custom endpoint');
    expect(new CustomEndpointAdapter({ providerId: 'myserver', name: 'My Server' }).id).toBe('myserver');
  });

  it('discovers models from the endpoint /v1/models', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ data: [{ id: 'local-7b' }, { id: 'local-13b' }] })]);
    const a = new CustomEndpointAdapter({ providerId: 'myserver', baseUrl: 'http://localhost:8080', fetch });
    const models = await a.listModels();
    expect(calls[0]?.url).toBe('http://localhost:8080/v1/models');
    expect(models.map((m) => m.id)).toEqual(['local-7b', 'local-13b']);
  });

  it('falls back to the offline cache when /v1/models is unreachable', async () => {
    const a = new CustomEndpointAdapter({
      providerId: 'myserver',
      baseUrl: 'http://localhost:8080',
      fetch: mockFetch([], { throw: true }).fetch,
    });
    expect(await a.listModels()).toEqual([]);
    a.setModelCache([
      {
        id: 'cached-7b',
        name: 'cached-7b',
        capabilities: { toolCalling: false, streaming: false, multimodal: false, structuredOutput: false },
      },
    ]);
    expect((await a.listModels()).map((m) => m.id)).toEqual(['cached-7b']);
  });

  it('sends the API key as Bearer and posts to the endpoint /v1/chat/completions', async () => {
    const { fetch, calls } = mockFetch([jsonResponse(openaiChatResponse('local-7b'))]);
    const a = new CustomEndpointAdapter({
      providerId: 'myserver',
      apiKey: 'secret-key',
      baseUrl: 'http://localhost:8080',
      fetch,
    });
    const res = await a.chat({
      model: 'local-7b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });
    expect(calls[0]?.url).toBe('http://localhost:8080/v1/chat/completions');
    expect(calls[0]?.init?.headers?.['authorization']).toBe('Bearer secret-key');
    expect(res.content).toEqual([{ type: 'text', text: 'Hello from endpoint' }]);
    expect(res.usage).toEqual({ inputTokens: 4, outputTokens: 6 });
    expect(res.stopReason).toBe('end');
  });

  it('applies modelMap before sending (UAS id → endpoint id)', async () => {
    const { fetch, calls } = mockFetch([jsonResponse(openaiChatResponse('endpoint-model'))]);
    const a = new CustomEndpointAdapter({
      providerId: 'myserver',
      apiKey: 'k',
      baseUrl: 'http://localhost:8080',
      modelMap: { 'my-model': 'endpoint-model' },
      fetch,
    });
    await a.chat({ model: 'my-model', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
    const body = callBody(calls[0] as RecordedCall);
    expect(body.model).toBe('endpoint-model');
  });

  it('streams via the OpenAI-compatible SSE contract', async () => {
    const a = new CustomEndpointAdapter({
      providerId: 'myserver',
      apiKey: 'k',
      baseUrl: 'http://localhost:8080',
      fetch: mockFetch([
        sseResponse([
          'data: {"id":"1","model":"local-7b","choices":[{"delta":{"content":"Hel"},"finish_reason":null}]}',
          'data: {"id":"1","model":"local-7b","choices":[{"delta":{"content":"lo"},"finish_reason":"stop"}]}',
          'data: [DONE]',
        ]),
      ]).fetch,
    });
    let text = '';
    for await (const ev of a.chatStream({
      model: 'local-7b',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    })) {
      if (ev.type === 'textDelta') text += ev.text;
      if (ev.type === 'done') expect(ev.response.stopReason).toBe('end');
    }
    expect(text).toBe('Hello');
  });

  it('offers only its fixed model list, and refuses any other model', async () => {
    const { fetch, calls } = mockFetch([jsonResponse(openaiChatResponse('a-1'))]);
    const a = new CustomEndpointAdapter({
      providerId: 'nim',
      apiKey: 'k',
      baseUrl: 'https://example.test/v1',
      models: ['a-1', 'b-2'],
      fetch,
    });
    // The endpoint's own catalog is not asked for; the fixed list is the offer.
    expect((await a.listModels()).map((m) => m.id)).toEqual(['a-1', 'b-2']);
    expect(calls).toHaveLength(0);
    await a.chat({ model: 'a-1', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] });
    expect(callBody(calls[0] as RecordedCall).model).toBe('a-1');
    await expect(
      a.chat({ model: 'other', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] })
    ).rejects.toThrow('offers only: a-1, b-2');
  });

  it('surfaces a non-OK response as a structured ProviderError', async () => {
    const a = new CustomEndpointAdapter({
      providerId: 'myserver',
      apiKey: 'bad',
      baseUrl: 'http://localhost:8080',
      fetch: mockFetch([jsonResponse({ error: { message: 'nope' } }, 401)]).fetch,
    });
    await expect(
      a.chat({ model: 'm', messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }] })
    ).rejects.toMatchObject({
      code: 'auth',
      message: 'nope',
    });
  });
});
