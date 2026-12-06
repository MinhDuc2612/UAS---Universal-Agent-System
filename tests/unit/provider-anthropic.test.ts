import { describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const KEY = 'test-key';
const req = (over: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'claude-sonnet-4-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
  ...over,
});

describe('AnthropicAdapter (IN-002)', () => {
  it('discovers models from /v1/models with detected capabilities (IN-009)', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        data: [{ id: 'claude-sonnet-4-5', display_name: 'Claude Sonnet 4.5' }, { id: 'mylab-model-x' }],
      }),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const models = await adapter.listModels();

    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/models');
    expect(calls[0]?.init?.headers?.['x-api-key']).toBe(KEY);
    expect(calls[0]?.init?.headers?.['anthropic-version']).toBe('2023-06-01');
    expect(models.map((m) => m.id)).toEqual(['claude-sonnet-4-5', 'mylab-model-x']);
    expect(models[0]?.name).toBe('Claude Sonnet 4.5');
    expect(models[0]?.capabilities.toolCalling).toBe(true);
    expect(models[0]?.capabilities.streaming).toBe(true);
    // Unknown model: conservative profile, never assumed.
    expect(models[1]?.capabilities.toolCalling).toBe(false);
  });

  it('falls back to the known-models table when the API is unreachable (IN-009)', async () => {
    const { fetch } = mockFetch([], { throw: true });
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const models = await adapter.listModels();
    expect(models.map((m) => m.id)).toEqual(['claude-opus-4-1', 'claude-sonnet-4-5', 'claude-3-5-haiku-20241022']);
  });

  it('caches discovered models for later offline use (IN-009)', async () => {
    const { fetch } = mockFetch([jsonResponse({ data: [{ id: 'claude-future-1' }] })]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    expect((await adapter.listModels()).map((m) => m.id)).toEqual(['claude-future-1']);
    // Second call: queue exhausted → network down → cache is served.
    expect((await adapter.listModels()).map((m) => m.id)).toEqual(['claude-future-1']);
  });

  it('chat posts to /v1/messages with x-api-key and maps the response', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'hi there' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 12, output_tokens: 7 },
      }),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const res = await adapter.chat(req());

    expect(calls[0]?.url).toBe('https://api.anthropic.com/v1/messages');
    const headers = calls[0]?.init?.headers;
    expect(headers?.['x-api-key']).toBe(KEY);
    expect(headers?.['anthropic-version']).toBeDefined();
    const body = callBody(calls[0]!);
    expect(body.model).toBe('claude-sonnet-4-5');
    expect(body.max_tokens).toBe(4096);

    expect(res.content).toEqual([{ type: 'text', text: 'hi there' }]);
    expect(res.stopReason).toBe('end');
    expect(res.usage).toEqual({ inputTokens: 12, outputTokens: 7 });
  });

  it('moves system messages to the top-level system field', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    await adapter.chat(
      req({
        messages: [
          { role: 'system', content: [{ type: 'text', text: 'be brief' }] },
          { role: 'user', content: [{ type: 'text', text: 'hi' }] },
        ],
      })
    );
    const body = callBody(calls[0]!);
    expect(body.system).toBe('be brief');
    const messages = body.messages as Array<{ role: string }>;
    expect(messages.every((m) => m.role !== 'system')).toBe(true);
  });

  it('maps tool_use blocks to toolCall content', async () => {
    const { fetch } = mockFetch([
      jsonResponse({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [
          { type: 'text', text: 'let me check' },
          { type: 'tool_use', id: 'tu_1', name: 'get_weather', input: { city: 'Hanoi' } },
        ],
        stop_reason: 'tool_use',
        usage: { input_tokens: 5, output_tokens: 9 },
      }),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const res = await adapter.chat(req());
    expect(res.stopReason).toBe('toolCall');
    expect(res.content).toEqual([
      { type: 'text', text: 'let me check' },
      { type: 'toolCall', id: 'tu_1', name: 'get_weather', input: { city: 'Hanoi' } },
    ]);
  });

  it('sends tool definitions as input_schema', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        id: 'msg_1',
        type: 'message',
        role: 'assistant',
        content: [{ type: 'text', text: 'ok' }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 },
      }),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    await adapter.chat(
      req({
        tools: [
          {
            name: 'get_weather',
            description: 'Get the weather',
            parameters: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
          },
        ],
      })
    );
    const body = callBody(calls[0]!);
    expect(body.tools).toEqual([
      {
        name: 'get_weather',
        description: 'Get the weather',
        input_schema: { type: 'object', properties: { city: { type: 'string' } }, required: ['city'] },
      },
    ]);
  });

  it('streams text deltas and ends with done', async () => {
    const { fetch } = mockFetch([
      sseResponse([
        'data: {"type":"message_start","message":{"usage":{"input_tokens":4,"output_tokens":0}}}',
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"text","text":""}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"Hel"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"text_delta","text":"lo"}}',
        'data: {"type":"message_delta","delta":{"stop_reason":"end_turn"},"usage":{"output_tokens":3}}',
      ]),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);

    expect(events.filter((e) => e.type === 'textDelta').map((e) => (e.type === 'textDelta' ? e.text : ''))).toEqual([
      'Hel',
      'lo',
    ]);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'text', text: 'Hello' }]);
      expect(done.response.stopReason).toBe('end');
      expect(done.response.usage.inputTokens).toBe(4);
    }
  });

  it('streams tool-call start + partial JSON deltas', async () => {
    const { fetch } = mockFetch([
      sseResponse([
        'data: {"type":"content_block_start","index":0,"content_block":{"type":"tool_use","id":"tu_9","name":"search"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"{\\"q\\":\\"ua"}}',
        'data: {"type":"content_block_delta","index":0,"delta":{"type":"input_json_delta","partial_json":"s\\"}"}}',
        'data: {"type":"message_delta","delta":{"stop_reason":"tool_use"}}',
      ]),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const events = [];
    for await (const event of adapter.chatStream(
      req({
        tools: [{ name: 'search', description: 'Search', parameters: { type: 'object', properties: {} } }],
      })
    )) {
      events.push(event);
    }

    expect(events[0]).toEqual({ type: 'toolCallStart', id: 'tu_9', name: 'search' });
    const deltas = events.filter((e) => e.type === 'toolCallDelta');
    expect(deltas.map((e) => (e.type === 'toolCallDelta' ? e.inputJsonDelta : ''))).toEqual(['{"q":"ua', 's"}']);
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toEqual([{ type: 'toolCall', id: 'tu_9', name: 'search', input: { q: 'uas' } }]);
      expect(done.response.stopReason).toBe('toolCall');
    }
  });

  it('maps HTTP 401 to an auth ProviderError', async () => {
    const { fetch } = mockFetch([
      jsonResponse({ error: { type: 'authentication_error', message: 'invalid key' } }, 401),
    ]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    await expect(adapter.chat(req())).rejects.toEqual({
      code: 'auth',
      message: 'invalid key',
      retryable: false,
      raw: expect.anything(),
    });
  });

  it('maps HTTP 429 to a retryable rateLimit error', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'slow down' } }, 429)]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const err = await adapter.chat(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'rateLimit', retryable: true });
  });

  it('yields an error event on non-OK stream responses', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: { message: 'boom' } }, 500)]);
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const events = [];
    for await (const event of adapter.chatStream(req())) events.push(event);
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({ type: 'error', error: { code: 'server', retryable: true } });
  });

  it('wraps network failures into a ProviderError', async () => {
    const { fetch } = mockFetch([], { throw: true });
    const adapter = new AnthropicAdapter({ apiKey: KEY, fetch });
    const err = await adapter.chat(req()).catch((e: unknown) => e);
    expect(err).toMatchObject({ code: 'unknown', retryable: false });
  });
});
