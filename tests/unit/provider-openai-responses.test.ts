import { describe, expect, it } from 'vitest';
import { ApiKeyAuth } from '../../src/intelligence/providers/auth.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { OpenAIResponsesAdapter } from '../../src/intelligence/providers/openai-responses.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const sse = (...events: Array<Record<string, unknown>>): Response =>
  sseResponse(events.map((e) => `event: ${String(e['type'])}\ndata: ${JSON.stringify(e)}`));
const COMPLETED = {
  type: 'response.completed',
  response: { id: 'resp_1', usage: { input_tokens: 7, output_tokens: 3 } },
};
const adapter = (fetch: FetchFn): OpenAIResponsesAdapter =>
  new OpenAIResponsesAdapter({ auth: new ApiKeyAuth('plan-token'), fetch });
const ask: ChatRequest = { model: 'gpt-5.5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe('OpenAI Responses adapter (ChatGPT plan)', () => {
  it('maps every message kind and tools; store:false, stream:true; never the banned fields', async () => {
    const { fetch, calls } = mockFetch([sse(COMPLETED)]);
    await adapter(fetch).chat({
      model: 'gpt-5.5',
      temperature: 0.2,
      maxTokens: 100,
      stopSequences: ['END'],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Be brief.' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', url: 'data:image/png;base64,AAAA', mimeType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading.' },
            { type: 'toolCall', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
          ],
        },
        { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'call_1', content: 'file text' }] },
      ],
    });
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer plan-token');
    expect(callBody(calls[0]!)).toEqual({
      model: 'gpt-5.5',
      instructions: 'Be brief.',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Look' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reading.' }] },
        { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'file text' },
      ],
      tools: [
        {
          type: 'function',
          name: 'read_file',
          description: 'Read a file',
          parameters: { type: 'object' },
          strict: false,
        },
      ],
      store: false,
      stream: true,
    });
  });

  it('streams text and two tool calls; usage comes from response.completed', async () => {
    const { fetch } = mockFetch([
      sse(
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo' },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'read_file' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"a.ts"}' },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'list_dir' },
        },
        { type: 'response.function_call_arguments.done', item_id: 'fc_2', arguments: '{"dir":"src"}' },
        COMPLETED
      ),
    ]);
    const events = await collect(adapter(fetch).chatStream(ask));
    expect(events.slice(0, 2)).toEqual([
      { type: 'textDelta', text: 'Hel' },
      { type: 'textDelta', text: 'lo' },
    ]);
    expect(events).toContainEqual({ type: 'toolCallStart', id: 'call_a', name: 'read_file' });
    expect(events).toContainEqual({ type: 'toolCallDelta', id: 'call_a', inputJsonDelta: '{"path":' });
    expect(events.at(-1)).toEqual({
      type: 'done',
      response: {
        model: 'gpt-5.5',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'toolCall', id: 'call_a', name: 'read_file', input: { path: 'a.ts' } },
          { type: 'toolCall', id: 'call_b', name: 'list_dir', input: { dir: 'src' } },
        ],
        stopReason: 'toolCall',
        usage: { inputTokens: 7, outputTokens: 3 },
        raw: { id: 'resp_1' },
      },
    });
  });

  it('maps incomplete, failed, error events and a cut stream', async () => {
    const last = async (...events: Array<Record<string, unknown>>): Promise<StreamEvent | undefined> =>
      (await collect(adapter(mockFetch([sse(...events)]).fetch).chatStream(ask))).at(-1);
    expect(
      await last({
        type: 'response.incomplete',
        response: { incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 1, output_tokens: 2 } },
      })
    ).toMatchObject({
      type: 'done',
      response: { stopReason: 'maxTokens', usage: { inputTokens: 1, outputTokens: 2 } },
    });
    expect(
      await last({
        type: 'response.failed',
        response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } },
      })
    ).toMatchObject({
      type: 'error',
      error: { code: 'rateLimit', message: expect.stringContaining('https://chatgpt.com/settings/usage') },
    });
    expect(await last({ type: 'error', code: 'server_error', message: 'boom' })).toMatchObject({
      type: 'error',
      error: { code: 'server', message: 'boom (server_error)' },
    });
    expect(await last({ type: 'response.output_text.delta', delta: 'cut' })).toMatchObject({
      type: 'error',
      error: { code: 'network' },
    });
  });

  it.each([
    [
      429,
      'subscription_sharing_usage_limit_exceeded',
      'rateLimit',
      false,
      'ChatGPT plan limit reached. See https://chatgpt.com/settings/usage (HTTP 429, subscription_sharing_usage_limit_exceeded, req_9)',
    ],
    [
      503,
      'subscription_sharing_usage_unavailable',
      'server',
      true,
      'ChatGPT usage check failed. Try again later. (HTTP 503, subscription_sharing_usage_unavailable, req_9)',
    ],
    [
      403,
      'subscription_sharing_user_not_eligible',
      'auth',
      false,
      'This ChatGPT account cannot use its plan in other apps. (HTTP 403, subscription_sharing_user_not_eligible, req_9)',
    ],
  ])('HTTP %i %s → %s', async (status, code, uasCode, retryable, message) => {
    const res = new Response(JSON.stringify({ error: { code, message: 'server text' } }), {
      status,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_9' },
    });
    await expect(adapter(mockFetch([res]).fetch).chat(ask)).rejects.toEqual({ code: uasCode, retryable, message });
  });

  it('lists models with display names, hides non-list ones, keeps the server order', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        data: [
          { id: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list' },
          { id: 'internal', display_name: 'Hidden', visibility: 'hide' },
          { id: 'gpt-5.5-mini', display_name: 'GPT-5.5 mini', visibility: 'list' },
        ],
      }),
    ]);
    const models = await adapter(fetch).listModels();
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/models');
    expect(models.map((m) => [m.id, m.name])).toEqual([
      ['gpt-5.5', 'GPT-5.5'],
      ['gpt-5.5-mini', 'GPT-5.5 mini'],
    ]);
  });
});
