import { describe, expect, it } from 'vitest';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'gpt-4o',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  ...over,
});

describe('OpenAIAdapter (IN-003)', () => {
  it('discovers models from /v1/models with detected capabilities (IN-009)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ data: [{ id: 'gpt-4o' }, { id: 'gpt-3.5-turbo' }, { id: 'some-new-model' }] }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const models = await adapter.listModels();

    expect(calls[0]?.url).toBe('https://api.openai.com/v1/models');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer k');
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-3.5-turbo', 'some-new-model']);
    expect(models.find((m) => m.id === 'gpt-4o')?.capabilities.toolCalling).toBe(true);
    expect(models.find((m) => m.id === 'gpt-3.5-turbo')?.capabilities.multimodal).toBe(false);
    // Unknown model: conservative profile, never assumed.
    expect(models.find((m) => m.id === 'some-new-model')?.capabilities.toolCalling).toBe(false);
  });

  it('falls back to the known-models table when the API is unreachable (IN-009)', async () => {
    const { fetch } = mockFetch([], { throw: true });
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const models = await adapter.listModels();
    expect(models.map((m) => m.id)).toEqual(['gpt-4o', 'gpt-4o-mini', 'gpt-3.5-turbo']);
  });

  it('caches discovered models for later offline use (IN-009)', async () => {
    const { fetch } = mockFetch([jsonResponse({ data: [{ id: 'gpt-5' }] })]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    expect((await adapter.listModels()).map((m) => m.id)).toEqual(['gpt-5']);
    // Second call: queue exhausted → network down → cache is served.
    expect((await adapter.listModels()).map((m) => m.id)).toEqual(['gpt-5']);
  });

  it('chat posts to /v1/chat/completions with Bearer auth', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'chatcmpl_1',
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'hi there' }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 8, completion_tokens: 4 },
      }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'sk-test', fetch });
    const res = await adapter.chat(req());

    expect(calls[0]?.url).toBe('https://api.openai.com/v1/chat/completions');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer sk-test');
    const body = callBody(calls[0]!);
    expect(body.model).toBe('gpt-4o');
    expect(body.stream).toBe(false);

    expect(res.content).toEqual([{ type: 'text', text: 'hi there' }]);
    expect(res.stopReason).toBe('end');
    expect(res.usage).toEqual({ inputTokens: 8, outputTokens: 4 });
  });

  it('works without an API key (local/self-hosted endpoint)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'local',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    ]);
    const adapter = new OpenAIAdapter({ baseUrl: 'http://localhost:8080/v1', fetch });
    const res = await adapter.chat(req({ model: 'local' }));
    expect(calls[0]?.init?.headers?.authorization).toBeUndefined();
    expect(res.content[0]).toEqual({ type: 'text', text: 'ok' });
  });

  it('maps model ids via modelMap for compat endpoints', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'llama3.1:8b',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    ]);
    const adapter = new OpenAIAdapter({
      baseUrl: 'http://localhost:1234/v1',
      modelMap: { 'my-alias': 'llama3.1:8b' },
      fetch,
    });
    await adapter.chat(req({ model: 'my-alias' }));
    expect(callBody(calls[0]!).model).toBe('llama3.1:8b');
    // A base URL given with /v1 is not doubled.
    expect(calls[0]?.url).toBe('http://localhost:1234/v1/chat/completions');
  });

  it('turns an HTTP 200 reply without choices into a clear error (LM Studio, wrong path)', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: 'Unexpected endpoint or method.' })]);
    const adapter = new OpenAIAdapter({ baseUrl: 'http://localhost:1234', fetch });
    await expect(adapter.chat(req({ model: 'local' }))).rejects.toMatchObject({
      message: 'The model server sent no answer: Unexpected endpoint or method.',
    });
  });

  it('maps tool_calls to toolCall content', async () => {
    const { fetch } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'gpt-4o',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                { id: 'call_1', type: 'function', function: { name: 'get_weather', arguments: '{"city":"Hanoi"}' } },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
      }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const res = await adapter.chat(req());
    expect(res.stopReason).toBe('toolCall');
    expect(res.content).toEqual([{ type: 'toolCall', id: 'call_1', name: 'get_weather', input: { city: 'Hanoi' } }]);
  });

  it('sends tools in OpenAI function format', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'c1',
        model: 'gpt-4o',
        choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
      }),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    await adapter.chat(
      req({
        tools: [
          {
            name: 'get_weather',
            description: 'Get the weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } } },
          },
        ],
      })
    );
    expect(callBody(calls[0]!).tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'get_weather',
          description: 'Get the weather',
          parameters: { type: 'object', properties: { city: { type: 'string' } } },
        },
      },
    ]);
  });

  it('streams text deltas, stops at [DONE], ends with done', async () => {
    const { fetch } = mockFetch([
      sseResponse([
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"role":"assistant","content":"He"},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"content":"llo"},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{},"finish_reason":"stop"}]}',
        'data: [DONE]',
      ]),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events.filter((e) => e.type === 'textDelta').map((e) => (e.type === 'textDelta' ? e.text : ''))).toEqual([
      'He',
      'llo',
    ]);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'text', text: 'Hello' }]);
      expect(done.response.stopReason).toBe('end');
    }
  });

  it('streams tool-call deltas across chunks', async () => {
    const { fetch } = mockFetch([
      sseResponse([
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_7","function":{"name":"search","arguments":""}}]},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\\"q\\":\\"a\\"}"}}]},"finish_reason":null}]}',
        'data: {"id":"c1","model":"gpt-4o","choices":[{"delta":{},"finish_reason":"tool_calls"}]}',
        'data: [DONE]',
      ]),
    ]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events[0]).toEqual({ type: 'toolCallStart', id: 'call_7', name: 'search' });
    const deltas = events.filter((e) => e.type === 'toolCallDelta');
    expect(deltas.map((e) => (e.type === 'toolCallDelta' ? e.inputJsonDelta : ''))).toEqual(['{"q":"a"}']);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'toolCall', id: 'call_7', name: 'search', input: { q: 'a' } }]);
      expect(done.response.stopReason).toBe('toolCall');
    }
  });

  it('maps HTTP 404 to a modelNotFound error', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'model not found' } }, 404)]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const err = await adapter.chat(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'modelNotFound', message: 'model not found' });
  });

  it('yields an error event on non-OK stream responses', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'overloaded' } }, 529)]);
    const adapter = new OpenAIAdapter({ apiKey: 'k', fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', error: { code: 'server', retryable: true } });
  });
});
