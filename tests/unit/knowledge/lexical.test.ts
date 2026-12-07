import { describe, expect, it } from 'vitest';
import { LexicalIndex } from '../../../src/intelligence/knowledge/lexical.js';
import type { Chunk } from '../../../src/intelligence/knowledge/types.js';

function chunk(id: string, text: string): Chunk {
  return { id, sourceId: 's', title: 'T', text, charStart: 0, charEnd: text.length, index: 0 };
}

describe('LexicalIndex (BM25, IN-011)', () => {
  it('scores a matching chunk above a non-matching one', () => {
    const index = new LexicalIndex([chunk('a', 'the model hub downloads models'), chunk('b', 'the weather is sunny')]);
    const scores = index.scores('model hub download');
    expect(scores.get(0)).toBeGreaterThan(0);
    expect(scores.get(1)).toBeUndefined();
  });

  it('ranks a chunk with more matching query terms higher', () => {
    const index = new LexicalIndex([
      chunk('a', 'retrieval system overview'),
      chunk('b', 'retrieval augmented generation with citations'),
    ]);
    const scores = index.scores('retrieval augmented generation');
    expect(scores.get(1)!).toBeGreaterThan(scores.get(0)!);
  });

  it('returns an empty map for an empty query', () => {
    const index = new LexicalIndex([chunk('a', 'hello world')]);
    expect(index.scores('')).toEqual(new Map());
  });

  it('returns an empty map for an empty corpus', () => {
    const index = new LexicalIndex([]);
    expect(index.scores('anything')).toEqual(new Map());
  });

  it('is case-insensitive', () => {
    const index = new LexicalIndex([chunk('a', 'The Model Hub')]);
    expect(index.scores('model hub')).toEqual(index.scores('MODEL HUB'));
  });

  it('exposes size and chunkAt', () => {
    const index = new LexicalIndex([chunk('a', 'one'), chunk('b', 'two')]);
    expect(index.size).toBe(2);
    expect(index.chunkAt(1)!.id).toBe('b');
  });
});
