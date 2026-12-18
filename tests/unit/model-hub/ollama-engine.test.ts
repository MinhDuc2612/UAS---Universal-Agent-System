import { describe, expect, it } from 'vitest';
import { OllamaEngine } from '../../../src/intelligence/model-hub/ollama-engine.js';
import { callBody, jsonResponse, mockFetch } from '../provider-mocks.js';

const TAGS = {
  models: [
    { name: 'llama3.1:8b', size: 4_900_000_000, details: { family: 'llama', parameter_size: '8B' } },
    { name: 'qwen2:0.5b' },
  ],
};
const PS = {
  models: [{ name: 'llama3.1:8b', size: 4_900_000_000, size_vram: 4_900_000_000 }],
};

describe('OllamaEngine (LMH-006)', () => {
  it('list() merges /api/tags with /api/ps loaded state', async () => {
    const { fetch } = mockFetch([jsonResponse(TAGS), jsonResponse(PS)]);
    const engine = new OllamaEngine({ fetch });
    const models = await engine.list();
    expect(models).toHaveLength(2);
    const llama = models.find((m) => m.id === 'llama3.1:8b');
    expect(llama?.loaded).toBe(true);
    expect(llama?.source).toBe('ollama');
    expect(llama?.version).toBe('8b');
    expect(llama?.sizeBytes).toBe(4_900_000_000);
    const qwen = models.find((m) => m.id === 'qwen2:0.5b');
    expect(qwen?.loaded).toBe(false);
    expect(qwen?.version).toBe('0.5b');
  });

  it('list() tolerates a failed /api/ps (nothing loaded)', async () => {
    const { fetch } = mockFetch([jsonResponse(TAGS), jsonResponse({ error: 'no server' }, 500)]);
    const engine = new OllamaEngine({ fetch });
    const models = await engine.list();
    expect(models).toHaveLength(2);
    expect(models.every((m) => m.loaded === false)).toBe(true);
  });

  it('load() POSTs /api/generate with no prompt and keep_alive -1', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    const engine = new OllamaEngine({ fetch });
    await engine.load('llama3.1:8b');
    expect(calls).toHaveLength(1);
    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/generate');
    expect(callBody(calls[0]!)).toEqual({ model: 'llama3.1:8b', keep_alive: -1, stream: false });
  });

  it('load() sends num_ctx when a context length is set', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    const engine = new OllamaEngine({ fetch });
    await engine.load('llama3.1:8b', { contextLength: 4096 });
    expect(callBody(calls[0]!)).toEqual({
      model: 'llama3.1:8b',
      keep_alive: -1,
      stream: false,
      options: { num_ctx: 4096 },
    });
  });

  it('unload() POSTs /api/generate with keep_alive 0', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    const engine = new OllamaEngine({ fetch });
    await engine.unload('llama3.1:8b');
    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/generate');
    expect(callBody(calls[0]!)).toEqual({ model: 'llama3.1:8b', keep_alive: 0, stream: false });
  });

  it('status() returns the live loaded models from /api/ps', async () => {
    const { fetch } = mockFetch([jsonResponse(PS)]);
    const engine = new OllamaEngine({ fetch });
    const models = await engine.status();
    expect(models).toHaveLength(1);
    expect(models[0]?.id).toBe('llama3.1:8b');
    expect(models[0]?.loaded).toBe(true);
    expect(models[0]?.sizeBytes).toBe(4_900_000_000);
  });

  it('endpointUrl() is the OpenAI-compatible /v1 endpoint (LMH-009)', () => {
    const engine = new OllamaEngine({ baseUrl: 'http://127.0.0.1:11434/' });
    expect(engine.endpointUrl()).toBe('http://127.0.0.1:11434/v1');
  });

  it('throws on a non-OK response', async () => {
    const { fetch } = mockFetch([jsonResponse({ error: 'not found' }, 404)]);
    const engine = new OllamaEngine({ fetch });
    await expect(engine.list()).rejects.toThrow(/HTTP 404/);
  });

  it('pull() reads NDJSON progress through success', async () => {
    const body = [
      '{"status":"pulling manifest"}',
      '{"status":"downloading","completed":50,"total":100}',
      '{"status":"downloading","completed":100,"total":100}',
      '{"status":"success"}',
    ].join('\n');
    const { fetch, calls } = mockFetch([new Response(body, { status: 200 })]);
    const engine = new OllamaEngine({ fetch });
    const progress: Array<{ received: number; total?: number; done: boolean }> = [];
    await engine.pull('qwen3:8b', { onProgress: (event) => progress.push(event) });
    expect(calls[0]?.url).toBe('http://127.0.0.1:11434/api/pull');
    expect(callBody(calls[0]!)).toEqual({ model: 'qwen3:8b', stream: true });
    expect(progress.at(-1)).toMatchObject({ received: 100, done: true });
    expect(progress.some((event) => event.received === 100 && event.total === 100)).toBe(true);
  });
});
