/** LMH-008: LoRA adapters on a vLLM server, tracked per base model by vLLM itself. */
import { describe, expect, it } from 'vitest';
import { VllmLora } from '../../../src/intelligence/model-hub/index.js';

type Sent = { url: string; method: string; body?: unknown };

function fakeVllm(status = 200, text = 'Success') {
  const sent: Sent[] = [];
  const fetch = async (url: string, init?: { method?: string; body?: unknown }): Promise<Response> => {
    sent.push({ url, method: init?.method ?? 'GET', ...(init?.body ? { body: JSON.parse(String(init.body)) } : {}) });
    if (url.endsWith('/v1/models')) {
      return Response.json({
        data: [
          { id: 'base-a', root: 'base-a', parent: null },
          { id: 'sql', root: '/loras/sql', parent: 'base-a' },
          { id: 'chat', root: 'org/chat-lora', parent: 'base-b' },
        ],
      });
    }
    return new Response(text, { status });
  };
  return { fetch, sent };
}

describe('LMH-008: LoRA adapters (vLLM)', () => {
  it('lists the adapters per base model', async () => {
    const v = fakeVllm();
    const lora = new VllmLora({ baseUrl: 'http://h:8000/v1/', fetch: v.fetch });
    expect(await lora.list()).toEqual([
      { name: 'sql', model: 'base-a', path: '/loras/sql' },
      { name: 'chat', model: 'base-b', path: 'org/chat-lora' },
    ]);
    expect(await lora.list('base-b')).toEqual([{ name: 'chat', model: 'base-b', path: 'org/chat-lora' }]);
    expect(v.sent[0]!.url).toBe('http://h:8000/v1/models');
  });

  it('attaches and detaches an adapter', async () => {
    const v = fakeVllm();
    const lora = new VllmLora({ baseUrl: 'http://h:8000', fetch: v.fetch });
    await lora.attach('sql', '/loras/sql');
    await lora.detach('sql');
    expect(v.sent).toEqual([
      {
        url: 'http://h:8000/v1/load_lora_adapter',
        method: 'POST',
        body: { lora_name: 'sql', lora_path: '/loras/sql' },
      },
      { url: 'http://h:8000/v1/unload_lora_adapter', method: 'POST', body: { lora_name: 'sql' } },
    ]);
  });

  it('a server without runtime LoRA says how to turn it on', async () => {
    const lora = new VllmLora({ baseUrl: 'http://h:8000', fetch: fakeVllm(404, 'Not Found').fetch });
    await expect(lora.attach('sql', '/x')).rejects.toThrow(/VLLM_ALLOW_RUNTIME_LORA_UPDATING/);
  });

  it('a refused adapter gives the server reason', async () => {
    const lora = new VllmLora({ baseUrl: 'http://h:8000', fetch: fakeVllm(400, 'adapter sql already loaded').fetch });
    await expect(lora.attach('sql', '/x')).rejects.toThrow(/already loaded/);
  });
});
