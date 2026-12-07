import { describe, expect, it } from 'vitest';
import { hybridSearch } from '../../../src/intelligence/knowledge/hybrid.js';
import type { Chunk } from '../../../src/intelligence/knowledge/types.js';

function chunk(id: string): Chunk {
  return { id, sourceId: 's', title: 'T', text: id, charStart: 0, charEnd: id.length, index: 0 };
}

describe('hybridSearch (IN-011)', () => {
  it('returns [] when neither channel matches', () => {
    const chunks = [chunk('a'), chunk('b')];
    expect(hybridSearch(chunks, new Map(), new Map())).toHaveLength(0);
  });

  it('blends lexical and vector scores with alpha', () => {
    const chunks = [chunk('a'), chunk('b')];
    const lexical = new Map<number, number>([
      [0, 10],
      [1, 0],
    ]);
    const vector = new Map<number, number>([
      [0, 0],
      [1, 1],
    ]);
    // alpha=1 → purely lexical: chunk a (10) wins.
    const lexOnly = hybridSearch(chunks, lexical, vector, { alpha: 1 });
    expect(lexOnly[0]!.chunk.id).toBe('a');
    expect(lexOnly[0]!.lexicalScore).toBeCloseTo(1, 5);
    // alpha=0 → purely vector: chunk b (cosine 1 → 1.0) wins.
    const vecOnly = hybridSearch(chunks, lexical, vector, { alpha: 0 });
    expect(vecOnly[0]!.chunk.id).toBe('b');
    expect(vecOnly[0]!.vectorScore).toBeCloseTo(1, 5);
  });

  it('normalizes lexical to [0,1] and cosine to [0,1]', () => {
    const chunks = [chunk('a'), chunk('b')];
    const lexical = new Map<number, number>([
      [0, 20],
      [1, 10],
    ]);
    const vector = new Map<number, number>([
      [0, 1],
      [1, -1],
    ]);
    const results = hybridSearch(chunks, lexical, vector, { alpha: 0.5 });
    const a = results.find((r) => r.chunk.id === 'a')!;
    const b = results.find((r) => r.chunk.id === 'b')!;
    expect(a.lexicalScore).toBeCloseTo(1, 5); // 20/20
    expect(b.lexicalScore).toBeCloseTo(0.5, 5); // 10/20
    expect(a.vectorScore).toBeCloseTo(1, 5); // (1+1)/2
    expect(b.vectorScore).toBeCloseTo(0, 5); // (-1+1)/2
  });

  it('caps results at topK and sorts by score desc', () => {
    const chunks = [chunk('a'), chunk('b'), chunk('c'), chunk('d')];
    const lexical = new Map<number, number>([
      [0, 4],
      [1, 3],
      [2, 2],
      [3, 1],
    ]);
    const results = hybridSearch(chunks, lexical, new Map(), { alpha: 1, topK: 2 });
    expect(results).toHaveLength(2);
    expect(results[0]!.chunk.id).toBe('a');
    expect(results[1]!.chunk.id).toBe('b');
  });

  it('includes a chunk matched by only one channel', () => {
    const chunks = [chunk('a'), chunk('b')];
    const lexical = new Map<number, number>([[0, 5]]);
    const vector = new Map<number, number>([[1, 0.8]]);
    const results = hybridSearch(chunks, lexical, vector, { alpha: 0.5 });
    expect(results.map((r) => r.chunk.id).sort()).toEqual(['a', 'b']);
  });
});
