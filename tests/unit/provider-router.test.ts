import { describe, expect, it, vi } from 'vitest';
import { DEFAULT_MODEL, ModelRouter, NO_PROVIDER_ON } from '../../src/intelligence/providers/router.js';
import type {
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  StreamEvent,
  UasId,
} from '../../src/intelligence/providers/interface.js';

/** A scripted in-memory adapter for router tests (no network). */
class StubAdapter implements ProviderAdapter {
  readonly id: UasId;
  readonly name: string;
  private calls = 0;

  constructor(
    id: UasId,
    private readonly behavior:
      | { fail: number; response: ChatResponse }
      | { fail: number; stream: StreamEvent[] }
      | { fail: 'always'; error: string } = {
      fail: 0,
      response: {
        model: 'stub',
        content: [{ type: 'text', text: `ok from ${id}` }],
        stopReason: 'end',
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    }
  ) {
    this.id = id;
    this.name = id;
  }

  get callCount(): number {
    return this.calls;
  }

  async listModels() {
    return [];
  }

  async chat(_request: ChatRequest): Promise<ChatResponse> {
    this.calls += 1;
    const b = this.behavior;
    if ('response' in b) {
      if (b.fail > 0 && this.calls <= b.fail) throw new Error(`provider ${this.id} failed`);
      return { ...b.response, model: _request.model };
    }
    throw new Error('error' in b ? b.error : 'stream failure');
  }

  async *chatStream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    this.calls += 1;
    const b = this.behavior;
    if ('response' in b) {
      if (b.fail > 0 && this.calls <= b.fail) throw new Error(`provider ${this.id} failed`);
      const response: ChatResponse = { ...b.response, model: _request.model };
      yield { type: 'textDelta', text: response.content[0]?.type === 'text' ? response.content[0].text : '' };
      yield { type: 'done', response };
      return;
    }
    if ('stream' in b) {
      if (b.fail > 0 && this.calls <= b.fail) throw new Error(`provider ${this.id} failed`);
      for (const event of b.stream) yield event;
      return;
    }
    throw new Error(b.error);
  }
}

const req = (model: UasId = 'claude-sonnet-4-5'): ChatRequest => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
});

describe('ModelRouter (IN-007)', () => {
  it('routes by regex rule to the matching provider', async () => {
    const anthropic = new StubAdapter('anthropic');
    const openai = new StubAdapter('openai');
    const router = new ModelRouter({ rules: [{ match: /^claude-/, provider: 'anthropic' }] })
      .register(anthropic)
      .register(openai);

    const res = await router.chat(req('claude-sonnet-4-5'));
    expect(res.content[0]).toEqual({ type: 'text', text: 'ok from anthropic' });
    expect(anthropic.callCount).toBe(1);
    expect(openai.callCount).toBe(0);
  });

  it('routes by string-prefix rule', async () => {
    const anthropic = new StubAdapter('anthropic');
    const openai = new StubAdapter('openai');
    const router = new ModelRouter({ rules: [{ match: 'gpt-', provider: 'openai' }] })
      .register(anthropic)
      .register(openai);
    const res = await router.chat(req('gpt-4o'));
    expect(res.content[0]).toEqual({ type: 'text', text: 'ok from openai' });
  });

  it('defaults to the first registered adapter when no rule matches', async () => {
    const anthropic = new StubAdapter('anthropic');
    const openai = new StubAdapter('openai');
    const router = new ModelRouter({ rules: [{ match: /^claude-/, provider: 'anthropic' }] })
      .register(anthropic)
      .register(openai);
    const res = await router.chat(req('some-unknown-model'));
    expect(res.content[0]).toEqual({ type: 'text', text: 'ok from anthropic' });
  });

  it('resolve() reports the target without calling it', () => {
    const anthropic = new StubAdapter('anthropic');
    const openai = new StubAdapter('openai');
    const router = new ModelRouter({ rules: [{ match: /^claude-/, provider: 'anthropic' }] })
      .register(anthropic)
      .register(openai);
    expect(router.resolve(req('claude-sonnet-4-5'))).toBe(anthropic);
    expect(router.resolve(req('gpt-4o'))).toBe(anthropic);
    expect(router.providerIds).toEqual(['anthropic', 'openai']);
  });

  it("falls back along the rule's explicit list, asking for the fallback's own model", async () => {
    const anthropic = new StubAdapter('anthropic', { fail: 'always', error: 'anthropic down' });
    const openai = new StubAdapter('openai');
    const router = new ModelRouter({
      rules: [{ match: /^claude-/, provider: 'anthropic', fallback: [{ provider: 'openai', model: 'gpt-4o' }] }],
    })
      .register(anthropic)
      .register(openai);

    const res = await router.chat(req('claude-sonnet-4-5'));
    expect(res.content[0]).toEqual({ type: 'text', text: 'ok from openai' });
    expect(res.model).toBe('gpt-4o');
    expect(anthropic.callCount).toBe(1);
    expect(openai.callCount).toBe(1);
  });

  it('never tries another provider that is not in the fallback list (no data leak)', async () => {
    const ollama = new StubAdapter('ollama', { fail: 'always', error: 'ollama is off' });
    const cloud = new StubAdapter('anthropic');
    const router = new ModelRouter({ rules: [{ match: /^/, provider: 'ollama' }] }).register(cloud).register(ollama);
    await expect(router.chat(req('qwen3:27b'))).rejects.toThrow('ollama is off');
    expect(cloud.callCount).toBe(0);
  });

  it('throws the last error when every listed fallback fails', async () => {
    const a = new StubAdapter('anthropic', { fail: 'always', error: 'a down' });
    const b = new StubAdapter('openai', { fail: 'always', error: 'b down' });
    const router = new ModelRouter({
      rules: [{ match: 'claude-', provider: 'anthropic', fallback: [{ provider: 'openai', model: 'gpt-4o' }] }],
    })
      .register(a)
      .register(b);
    await expect(router.chat(req('claude-sonnet-4-5'))).rejects.toThrow('b down');
    expect(a.callCount).toBe(1);
    expect(b.callCount).toBe(1);
  });

  it("uses defaultModel for the 'default' model and refuses when none is set", async () => {
    const a = new StubAdapter('ollama');
    const withDefault = new ModelRouter({ defaultModel: 'qwen3:27b' }).register(a);
    expect((await withDefault.chat(req(DEFAULT_MODEL))).model).toBe('qwen3:27b');
    const without = new ModelRouter().register(new StubAdapter('ollama'));
    await expect(without.chat(req(DEFAULT_MODEL))).rejects.toThrow('No model chosen');
  });

  it('throws a clear error when no adapters are registered', async () => {
    const router = new ModelRouter();
    await expect(router.chat(req())).rejects.toThrow('no adapters registered');
  });

  it('tracks cost per call using the price table', async () => {
    const anthropic = new StubAdapter('anthropic', {
      fail: 0,
      response: {
        model: 'stub',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end',
        usage: { inputTokens: 1_000_000, outputTokens: 500_000 },
      },
    });
    const router = new ModelRouter({
      prices: { 'claude-sonnet-4-5': { inputPerMTokens: 3, outputPerMTokens: 15 } },
    }).register(anthropic);
    await router.chat(req('claude-sonnet-4-5'));

    expect(router.costs).toHaveLength(1);
    expect(router.costs[0]?.costUsd).toBeCloseTo(3 * 1 + 15 * 0.5, 10); // $10.50
    expect(router.totalCostUsd()).toBeCloseTo(10.5, 10);
  });

  it('costs 0 for unpriced (e.g. local) models', async () => {
    const ollama = new StubAdapter('ollama', {
      fail: 0,
      response: {
        model: 'stub',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end',
        usage: { inputTokens: 100, outputTokens: 50 },
      },
    });
    const router = new ModelRouter().register(ollama);
    await router.chat(req('llama3.1:8b'));
    expect(router.costs[0]?.costUsd).toBe(0);
    expect(router.totalCostUsd()).toBe(0);
  });

  it('accumulates cost across calls and attributes the provider', async () => {
    const a = new StubAdapter('anthropic', {
      fail: 0,
      response: {
        model: 'stub',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end',
        usage: { inputTokens: 100, outputTokens: 10 },
      },
    });
    const router = new ModelRouter({ prices: { m1: { inputPerMTokens: 10, outputPerMTokens: 20 } } }).register(a);
    await router.chat(req('m1'));
    await router.chat(req('m1'));
    expect(router.costs).toHaveLength(2);
    expect(router.costs.every((c) => c.provider === 'anthropic')).toBe(true);
    expect(router.totalCostUsd()).toBeCloseTo((2 * (100 * 10 + 10 * 20)) / 1_000_000, 12);
  });

  it('streams with fallback before any event is yielded', async () => {
    const a = new StubAdapter('anthropic', { fail: 'always', error: 'a down' });
    const b = new StubAdapter('openai');
    const router = new ModelRouter({
      rules: [{ match: 'claude-', provider: 'anthropic', fallback: [{ provider: 'openai', model: 'gpt-4o' }] }],
    })
      .register(a)
      .register(b);
    const events: StreamEvent[] = [];
    for await (const event of router.chatStream(req())) events.push(event);
    expect(events.at(-1)?.type).toBe('done');
    expect(b.callCount).toBe(1);
  });

  it('streams and records cost on done', async () => {
    const a = new StubAdapter('anthropic', {
      fail: 0,
      response: {
        model: 'stub',
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end',
        usage: { inputTokens: 10, outputTokens: 5 },
      },
    });
    const router = new ModelRouter({ prices: { m1: { inputPerMTokens: 1, outputPerMTokens: 1 } } }).register(a);
    const events: StreamEvent[] = [];
    for await (const event of router.chatStream(req('m1'))) events.push(event);
    expect(events.at(-1)?.type).toBe('done');
    expect(router.costs).toHaveLength(1);
    expect(router.totalCostUsd()).toBeCloseTo(15 / 1_000_000, 12);
  });

  it('surfaces a mid-stream failure instead of retrying', async () => {
    const a = new StubAdapter('anthropic', {
      fail: 0,
      stream: [
        { type: 'textDelta', text: 'partial' },
        { type: 'error', error: { code: 'server', message: 'mid-stream', retryable: true } },
      ],
    });
    const b = new StubAdapter('openai');
    const router = new ModelRouter().register(a).register(b);
    const events: StreamEvent[] = [];
    for await (const event of router.chatStream(req())) events.push(event);
    expect(events).toEqual([
      { type: 'textDelta', text: 'partial' },
      { type: 'error', error: { code: 'server', message: 'mid-stream', retryable: true } },
    ]);
    expect(b.callCount).toBe(0);
    // No done event → no cost recorded.
    expect(router.costs).toHaveLength(0);
  });

  it('ignores duplicate adapter registration', () => {
    const a = new StubAdapter('anthropic');
    const router = new ModelRouter().register(a).register(a);
    expect(router.providerIds).toEqual(['anthropic']);
  });
});

describe('ModelRouter.listModels', () => {
  it("lists every adapter's models; one failing adapter hides nothing else", async () => {
    const good = new StubAdapter('ollama');
    vi.spyOn(good, 'listModels').mockResolvedValue([{ id: 'ollama:qwen3' }] as never);
    const bad = new StubAdapter('openai');
    vi.spyOn(bad, 'listModels').mockRejectedValue(new Error('offline'));
    const router = new ModelRouter().register(bad).register(good);
    expect((await router.listModels()).map((m) => [m.id, m.provider])).toEqual([['ollama:qwen3', 'ollama']]);
  });
});

describe('strict provider selection (Phase 7d)', () => {
  const ask = (model: string): ChatRequest => ({ model, messages: [] });

  it('says no provider is on when none is registered', () => {
    const router = new ModelRouter({ strict: true, rules: [{ match: /^/, provider: 'ollama' }] });
    expect(() => router.resolve(ask('llama3'))).toThrow(NO_PROVIDER_ON);
  });

  it('fails a model whose provider is off instead of using another provider', () => {
    const router = new ModelRouter({
      strict: true,
      rules: [
        { match: /^claude-/, provider: 'anthropic' },
        { match: /^/, provider: 'ollama' },
      ],
    });
    router.register(new StubAdapter('anthropic'));
    expect(router.resolve(ask('claude-x')).id).toBe('anthropic');
    expect(() => router.resolve(ask('llama3'))).toThrow('No provider is on for model "llama3"');
  });
});
