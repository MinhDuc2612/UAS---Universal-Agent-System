import { describe, expect, it } from 'vitest';
import { ask } from '../../../src/intelligence/knowledge/rag.js';
import type { InferenceEngine } from '../../../src/runtime/agent-loop.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import type { SearchResult } from '../../../src/intelligence/knowledge/types.js';

function result(id: string, text: string): SearchResult {
  return {
    chunk: { id, sourceId: 's', title: 'Title', text, charStart: 0, charEnd: text.length, index: 0 },
    score: 1,
    lexicalScore: 1,
    vectorScore: 1,
  };
}

/** A mock engine that echoes the context it was given, so we can assert grounding. */
function mockEngine(last: { request?: ChatRequest }): InferenceEngine {
  return {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      last.request = request;
      return {
        model: request.model,
        content: [{ type: 'text', text: 'Grounded answer.' }],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
}

describe('ask (RAG, IN-011)', () => {
  it('returns a no-context answer without calling the model', async () => {
    const last: { request?: ChatRequest } = {};
    const res = await ask('q', [], mockEngine(last), 'm');
    expect(res.answer).toMatch(/No relevant knowledge/);
    expect(res.citations).toHaveLength(0);
    expect(last.request).toBeUndefined();
  });

  it('grounds the answer in the retrieved context and returns citations', async () => {
    const last: { request?: ChatRequest } = {};
    const results = [result('c1', 'The capital of France is Paris.'), result('c2', 'Paris is in Europe.')];
    const res = await ask('What is the capital of France?', results, mockEngine(last), 'm');
    expect(res.answer).toBe('Grounded answer.');
    expect(res.citations).toHaveLength(2);
    expect(res.citations[0]!.position).toBe(1);
    expect(res.citations[0]!.chunkId).toBe('c1');
    expect(res.citations[1]!.position).toBe(2);
    // The model was asked with the context in the user message.
    const userText = last
      .request!.messages.find((m) => m.role === 'user')!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(userText).toContain('The capital of France is Paris.');
    expect(userText).toContain('[1]');
    expect(userText).toContain('What is the capital of France?');
  });

  it('respects topK when building the context', async () => {
    const last: { request?: ChatRequest } = {};
    const results = [result('c1', 'one'), result('c2', 'two'), result('c3', 'three')];
    const res = await ask('q', results, mockEngine(last), 'm', { topK: 2 });
    expect(res.citations).toHaveLength(2);
    const userText = last
      .request!.messages.find((m) => m.role === 'user')!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(userText).not.toContain('three');
  });

  it('uses a custom system prompt when provided', async () => {
    const last: { request?: ChatRequest } = {};
    await ask('q', [result('c1', 'x')], mockEngine(last), 'm', { system: 'Be terse.' });
    const sys = last
      .request!.messages.find((m) => m.role === 'system')!
      .content.map((b) => (b.type === 'text' ? b.text : ''))
      .join('');
    expect(sys).toBe('Be terse.');
  });
});
