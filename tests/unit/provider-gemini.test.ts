/**
 * UAS — Gemini provider adapter tests (IN-004).
 *
 * All mocked-HTTP: no network, no live keys. Canned Gemini REST responses are
 * fed through the injectable `FetchFn`.
 */
import { describe, it, expect } from 'vitest';
import { GeminiAdapter } from '../../src/intelligence/providers/gemini.js';
import { jsonResponse, sseResponse, mockFetch, callBody, type RecordedCall } from './provider-mocks.js';
import type { ChatRequest, ContentBlock } from '../../src/intelligence/providers/interface.js';

function req(overrides: Partial<ChatRequest> = {}): ChatRequest {
  return {
    model: 'gemini-2.0-flash',
    messages: [{ role: 'user', content: [{ type: 'text', text: 'Hello' }] }],
    ...overrides,
  };
}

function textResponse(text: string): ContentBlock {
  return { type: 'text', text };
}

describe('GeminiAdapter', () => {
  it('has a stable id and name', () => {
    const a = new GeminiAdapter();
    expect(a.id).toBe('gemini');
    expect(a.name).toBe('Google Gemini');
  });

  it('discovers models from /v1beta/models with detected capabilities (IN-009)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ models: [{ name: 'models/gemini-2.0-flash' }, { name: 'models/mylab-model-x' }] }),
    ]);
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    const models = await a.listModels();

    expect(calls[0]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models');
    expect(calls[0]?.init?.headers?.['x-goog-api-key']).toBe('k');
    // `models/` prefix is stripped.
    expect(models.map((m) => m.id)).toEqual(['gemini-2.0-flash', 'mylab-model-x']);
    expect(models[0]?.capabilities.toolCalling).toBe(true);
    expect(models[0]?.capabilities.streaming).toBe(true);
    // Unknown model: conservative profile, never assumed.
    expect(models[1]?.capabilities.toolCalling).toBe(false);
  });

  it('follows nextPageToken when the model list is paginated (IN-009)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ models: [{ name: 'models/gemini-a' }], nextPageToken: 'tok2' }),
      jsonResponse({ models: [{ name: 'models/gemini-b' }] }),
    ]);
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    const models = await a.listModels();
    expect(calls[1]?.url).toBe('https://generativelanguage.googleapis.com/v1beta/models?pageToken=tok2');
    expect(models.map((m) => m.id)).toEqual(['gemini-a', 'gemini-b']);
  });

  it('falls back to the known-models table when the API is unreachable (IN-009)', async () => {
    const { fetch } = mockFetch([], { throw: true });
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    const models = await a.listModels();
    expect(models.map((m) => m.id)).toEqual(['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash']);
  });

  it('caches discovered models for later offline use (IN-009)', async () => {
    const { fetch } = mockFetch([jsonResponse({ models: [{ name: 'models/gemini-future' }] })]);
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    expect((await a.listModels()).map((m) => m.id)).toEqual(['gemini-future']);
    // Second call: queue exhausted → network down → cache is served.
    expect((await a.listModels()).map((m) => m.id)).toEqual(['gemini-future']);
  });

  it('sends the API key in x-goog-api-key and posts to :generateContent', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        candidates: [{ content: { parts: [{ text: 'Hi' }] }, finishReason: 'STOP' }],
        usageMetadata: { promptTokenCount: 5, candidatesTokenCount: 3 },
      }),
    ]);
    const a = new GeminiAdapter({ apiKey: 'test-key', fetch });
    const res = await a.chat(req());
    expect(calls[0]?.url).toBe(
      'https://generativelanguage.googleapis.com/v1beta/models/gemini-2.0-flash:generateContent'
    );
    expect(calls[0]?.init?.headers?.['x-goog-api-key']).toBe('test-key');
    expect(res.content).toEqual([textResponse('Hi')]);
    expect(res.usage).toEqual({ inputTokens: 5, outputTokens: 3 });
    expect(res.stopReason).toBe('end');
  });

  it('maps the system message to systemInstruction', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] })]);
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    await a.chat(
      req({
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'Be brief' }] },
          { role: 'user', content: [{ type: 'text', text: 'Hi' }] },
        ],
      })
    );
    const body = callBody(calls[0] as RecordedCall);
    expect(body.systemInstruction).toEqual({ parts: [{ text: 'Be brief' }] });
    expect((body.contents as unknown[]).length).toBe(1);
  });

  it('maps tool calls to functionCall parts and parses the response', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        candidates: [
          {
            content: { parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] },
            finishReason: 'STOP',
          },
        ],
      }),
    ]);
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    const res = await a.chat(
      req({
        tools: [{ name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: {} } }],
      })
    );
    const body = callBody(calls[0] as RecordedCall);
    expect(body.tools).toEqual([
      {
        functionDeclarations: [
          { name: 'get_weather', description: 'Get weather', parameters: { type: 'object', properties: {} } },
        ],
      },
    ]);
    expect(res.content).toEqual([{ type: 'toolCall', id: 'gemini_0', name: 'get_weather', input: { city: 'Paris' } }]);
  });

  it('maps assistant toolCall + tool result back to Gemini parts', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ candidates: [{ content: { parts: [{ text: 'done' }] } }] })]);
    const a = new GeminiAdapter({ apiKey: 'k', fetch });
    await a.chat(
      req({
        messages: [
          { role: 'user', content: [{ type: 'text', text: 'weather in Paris?' }] },
          {
            role: 'assistant',
            content: [{ type: 'toolCall', id: 'gemini_0', name: 'get_weather', input: { city: 'Paris' } }],
          },
          { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'gemini_0', content: 'sunny' }] },
        ],
      })
    );
    const body = callBody(calls[0] as RecordedCall);
    const contents = body.contents as Array<{ role: string; parts: Array<Record<string, unknown>> }>;
    expect(contents[1]?.role).toBe('model');
    expect(contents[1]?.parts).toEqual([{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }]);
    expect(contents[2]?.role).toBe('user');
    expect(contents[2]?.parts).toEqual([{ functionResponse: { name: 'gemini_0', response: { content: 'sunny' } } }]);
  });

  it('maps finishReason MAX_TOKENS to maxTokens and SAFETY to refusal', async () => {
    const a1 = new GeminiAdapter({
      apiKey: 'k',
      fetch: mockFetch([jsonResponse({ candidates: [{ content: { parts: [] }, finishReason: 'MAX_TOKENS' }] })]).fetch,
    });
    expect((await a1.chat(req())).stopReason).toBe('maxTokens');
    const a2 = new GeminiAdapter({
      apiKey: 'k',
      fetch: mockFetch([jsonResponse({ candidates: [{ content: { parts: [] }, finishReason: 'SAFETY' }] })]).fetch,
    });
    expect((await a2.chat(req())).stopReason).toBe('refusal');
  });

  it('maps HTTP 401 to an auth ProviderError', async () => {
    const a = new GeminiAdapter({
      apiKey: 'bad',
      fetch: mockFetch([jsonResponse({ error: { message: 'unauthenticated' } }, 401)]).fetch,
    });
    await expect(a.chat(req())).rejects.toMatchObject({ code: 'auth', message: 'unauthenticated' });
  });

  it('streams text deltas and a final done event', async () => {
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}`;
    const a = new GeminiAdapter({
      apiKey: 'k',
      fetch: mockFetch([
        sseResponse([
          frame({
            candidates: [{ content: { parts: [{ text: 'Hel' }] } }],
            usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 1 },
          }),
          frame({
            candidates: [{ content: { parts: [{ text: 'lo' }] }, finishReason: 'STOP' }],
            usageMetadata: { promptTokenCount: 2, candidatesTokenCount: 2 },
          }),
        ]),
      ]).fetch,
    });
    const events: string[] = [];
    let done: ChatRequest['model'] | undefined;
    let finalText = '';
    for await (const ev of a.chatStream(req())) {
      if (ev.type === 'textDelta') {
        events.push(ev.text);
        finalText += ev.text;
      }
      if (ev.type === 'done') {
        done = ev.response.model;
        expect(ev.response.content).toEqual([textResponse('Hello')]);
        expect(ev.response.usage).toEqual({ inputTokens: 2, outputTokens: 2 });
      }
      if (ev.type === 'error') throw new Error(ev.error.message);
    }
    expect(events).toEqual(['Hel', 'lo']);
    expect(done).toBe('gemini-2.0-flash');
    expect(finalText).toBe('Hello');
  });

  it('streams tool calls as toolCallStart events', async () => {
    const frame = (obj: unknown) => `data: ${JSON.stringify(obj)}`;
    const a = new GeminiAdapter({
      apiKey: 'k',
      fetch: mockFetch([
        sseResponse([
          frame({
            candidates: [
              {
                content: { parts: [{ functionCall: { name: 'get_weather', args: { city: 'Paris' } } }] },
                finishReason: 'STOP',
              },
            ],
          }),
        ]),
      ]).fetch,
    });
    const starts: string[] = [];
    let toolName = '';
    for await (const ev of a.chatStream(req())) {
      if (ev.type === 'toolCallStart') {
        starts.push(ev.name);
        toolName = ev.name;
      }
      if (ev.type === 'done')
        expect(ev.response.content).toEqual([
          { type: 'toolCall', id: 'gemini_0', name: 'get_weather', input: { city: 'Paris' } },
        ]);
    }
    expect(starts).toEqual(['get_weather']);
    expect(toolName).toBe('get_weather');
  });

  it('yields an error event on a non-OK stream response', async () => {
    const a = new GeminiAdapter({
      apiKey: 'k',
      fetch: mockFetch([jsonResponse({ error: { message: 'boom' } }, 500)]).fetch,
    });
    const events: string[] = [];
    for await (const ev of a.chatStream(req())) events.push(ev.type);
    expect(events).toEqual(['error']);
  });

  it('uses a custom baseUrl when provided', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ candidates: [{ content: { parts: [{ text: 'ok' }] } }] })]);
    const a = new GeminiAdapter({ apiKey: 'k', baseUrl: 'http://localhost:9000/', fetch });
    await a.chat(req());
    expect(calls[0]?.url).toBe('http://localhost:9000/v1beta/models/gemini-2.0-flash:generateContent');
  });
});
