import { describe, expect, it } from 'vitest';
import type {
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  StreamEvent,
} from '../../src/intelligence/providers/interface.js';

/**
 * IN-001 acceptance: a 3rd party can implement ProviderAdapter without
 * core changes. This mock proves the contract is implementable and
 * usable end-to-end (chat + stream + capability declaration).
 */
class MockProvider implements ProviderAdapter {
  readonly id = 'mock';
  readonly name = 'Mock Provider';

  async listModels() {
    return [
      {
        id: 'mock-1',
        name: 'Mock 1',
        capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: true },
        maxContextTokens: 8192,
      },
    ];
  }

  async chat(request: ChatRequest) {
    const lastUser = [...request.messages].reverse().find((m) => m.role === 'user');
    const firstText = lastUser?.content.find((b) => b.type === 'text');
    const text = firstText?.type === 'text' ? firstText.text : '';
    const response: ChatResponse = {
      model: request.model,
      content: [{ type: 'text', text: `echo: ${text}` }],
      stopReason: 'end',
      usage: { inputTokens: 10, outputTokens: 5 },
    };
    return response;
  }

  async *chatStream(request: ChatRequest): AsyncIterable<StreamEvent> {
    const full = await this.chat(request);
    const block = full.content[0];
    if (block !== undefined && block.type === 'text') yield { type: 'textDelta', text: block.text };
    yield { type: 'done', response: full };
  }
}

describe('ProviderAdapter contract (IN-001)', () => {
  it('3rd-party implementation satisfies the interface', async () => {
    const provider: ProviderAdapter = new MockProvider();
    const models = await provider.listModels();
    expect(models[0]?.capabilities.toolCalling).toBe(true);
  });

  it('chat returns a well-formed response', async () => {
    const provider = new MockProvider();
    const res = await provider.chat({
      model: 'mock-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    expect(res.content[0]).toEqual({ type: 'text', text: 'echo: hi' });
    expect(res.stopReason).toBe('end');
    expect(res.usage.inputTokens).toBeGreaterThan(0);
  });

  it('chatStream ends with a done event', async () => {
    const provider = new MockProvider();
    const events: StreamEvent[] = [];
    for await (const event of provider.chatStream({
      model: 'mock-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'stream' }] }],
    })) {
      events.push(event);
    }
    expect(events.at(-1)?.type).toBe('done');
    expect(events.some((e) => e.type === 'textDelta')).toBe(true);
  });

  it('capabilities are declared, never assumed', async () => {
    const provider = new MockProvider();
    const model = (await provider.listModels())[0];
    expect(model).toBeDefined();
    // Callers must check capabilities before use (IN-008).
    expect(model?.capabilities.multimodal).toBe(false);
  });
});
