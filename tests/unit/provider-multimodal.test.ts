/**
 * UAS — multimodal input routed by capability (IN-013): an image goes only to
 * a model that can see it, and each provider gets it in its own wire format.
 */
import { describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import { CapabilityError, seesImages } from '../../src/intelligence/providers/capabilities.js';
import { GeminiAdapter } from '../../src/intelligence/providers/gemini.js';
import type {
  ChatRequest,
  ChatResponse,
  ModelInfo,
  ProviderAdapter,
  StreamEvent,
} from '../../src/intelligence/providers/interface.js';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { jsonResponse } from './provider-mocks.js';

const PNG = 'data:image/png;base64,iVBORw0KGgo=';
const withImage = (model: string, url = PNG): ChatRequest => ({
  model,
  messages: [
    {
      role: 'user',
      content: [
        { type: 'text', text: 'what is in this picture?' },
        { type: 'image', url, mimeType: 'image/png' },
      ],
    },
  ],
});

class Stub implements ProviderAdapter {
  readonly name: string;
  readonly seen: string[] = [];
  constructor(readonly id: string) {
    this.name = id;
  }
  listModels(): Promise<readonly ModelInfo[]> {
    return Promise.resolve([]);
  }
  chat(r: ChatRequest): Promise<ChatResponse> {
    this.seen.push(r.model);
    return Promise.resolve({
      model: r.model,
      content: [{ type: 'text', text: `ok ${this.id}` }],
      stopReason: 'end',
      usage: { inputTokens: 1, outputTokens: 1 },
    });
  }
  async *chatStream(r: ChatRequest): AsyncIterable<StreamEvent> {
    yield { type: 'done', response: await this.chat(r) };
  }
}

describe('IN-013: an image goes only to a model that can see it', () => {
  it('knows which models see images, and says so when it does not know', () => {
    expect(seesImages('anthropic', 'claude-sonnet-4-5')).toBe(true);
    expect(seesImages('openai', 'gpt-3.5-turbo')).toBe(false);
    expect(seesImages('openai', 'gpt-5')).toBe(true);
    expect(seesImages('ollama', 'qwen2.5vl:7b')).toBe(true);
    expect(seesImages('ollama', 'qwen3-vl:8b')).toBe(true);
    expect(seesImages('ollama', 'llava:13b')).toBe(true);
    expect(seesImages('ollama', 'llama3.2-vision:11b')).toBe(true);
    expect(seesImages('ollama', 'llama3.1:8b')).toBe(false);
    expect(seesImages('lmstudio', 'anything')).toBeUndefined();
  });

  it('skips a text-only model and uses the vision model in the fallback list', async () => {
    const ollama = new Stub('ollama');
    const anthropic = new Stub('anthropic');
    const router = new ModelRouter({
      rules: [
        { match: /^llama/, provider: 'ollama', fallback: [{ provider: 'anthropic', model: 'claude-sonnet-4-5' }] },
      ],
    })
      .register(ollama)
      .register(anthropic);
    expect((await router.chat(withImage('llama3.1:8b'))).model).toBe('claude-sonnet-4-5');
    expect(ollama.seen).toEqual([]);

    await router.chat({ model: 'llama3.1:8b', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    expect(ollama.seen).toEqual(['llama3.1:8b']); // text still goes to the first model
  });

  it('refuses before any call when no model on the route can see images', async () => {
    const ollama = new Stub('ollama');
    const router = new ModelRouter({ rules: [{ match: /^llama/, provider: 'ollama' }] }).register(ollama);
    await expect(router.chat(withImage('llama3.1:8b'))).rejects.toBeInstanceOf(CapabilityError);
    await expect(router.chat(withImage('llama3.1:8b'))).rejects.toThrow(/cannot read images/);
    expect(ollama.seen).toEqual([]);
  });

  it('tries a model it does not know: a custom endpoint may see images', async () => {
    const lm = new Stub('lmstudio');
    const router = new ModelRouter({ rules: [{ match: /./, provider: 'lmstudio' }] }).register(lm);
    await router.chat(withImage('qwen-vl-local'));
    expect(lm.seen).toEqual(['qwen-vl-local']);
  });
});

describe('IN-013: each provider gets the image in its own format', () => {
  const capture = (reply: unknown) => {
    const bodies: unknown[] = [];
    const fetch = (_url: string | URL | Request, init?: RequestInit): Promise<Response> => {
      bodies.push(JSON.parse(String(init?.body)));
      return Promise.resolve(jsonResponse(reply));
    };
    return { bodies, fetch };
  };

  it('Anthropic: a local image as base64, a web image as a URL', async () => {
    const { bodies, fetch } = capture({
      id: 'm',
      model: 'claude-sonnet-4-5',
      content: [{ type: 'text', text: 'a cat' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 1, output_tokens: 1 },
    });
    const a = new AnthropicAdapter({ apiKey: 'k', fetch });
    await a.chat(withImage('claude-sonnet-4-5'));
    await a.chat(withImage('claude-sonnet-4-5', 'https://example.com/cat.png'));
    const sent = (source: unknown) => ({
      messages: [{ content: [{ type: 'text' }, { type: 'image', source }] }],
    });
    expect(bodies[0]).toMatchObject(sent({ type: 'base64', media_type: 'image/png', data: 'iVBORw0KGgo=' }));
    expect(bodies[1]).toMatchObject(sent({ type: 'url', url: 'https://example.com/cat.png' }));
  });

  it('Gemini: inline data; a web image is refused with a clear message', async () => {
    const { bodies, fetch } = capture({
      candidates: [{ content: { parts: [{ text: 'a cat' }] }, finishReason: 'STOP' }],
      usageMetadata: { promptTokenCount: 1, candidatesTokenCount: 1 },
    });
    const g = new GeminiAdapter({ apiKey: 'k', fetch });
    await g.chat(withImage('gemini-2.5-flash'));
    expect(bodies[0]).toMatchObject({
      contents: [
        {
          parts: [
            { text: 'what is in this picture?' },
            { inlineData: { mimeType: 'image/png', data: 'iVBORw0KGgo=' } },
          ],
        },
      ],
    });
    await expect(g.chat(withImage('gemini-2.5-flash', 'https://example.com/cat.png'))).rejects.toThrow(/inline/);
  });

  it('Ollama: base64 in "images" for a local vision model; a web image is refused', async () => {
    const { bodies, fetch } = capture({
      model: 'qwen2.5vl:7b',
      message: { role: 'assistant', content: 'a cat' },
      done: true,
      prompt_eval_count: 1,
      eval_count: 1,
    });
    const o = new OllamaAdapter({ fetch });
    await o.chat(withImage('qwen2.5vl:7b'));
    expect(bodies[0]).toMatchObject({
      messages: [{ role: 'user', content: 'what is in this picture?', images: ['iVBORw0KGgo='] }],
    });
    await expect(o.chat(withImage('qwen2.5vl:7b', 'https://example.com/cat.png'))).rejects.toThrow(/inline/);
  });
});
