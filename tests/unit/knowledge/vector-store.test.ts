import { describe, expect, it } from 'vitest';
import { VectorStore } from '../../../src/intelligence/knowledge/vector-store.js';
import type { Chunk } from '../../../src/intelligence/knowledge/types.js';

function chunk(id: string): Chunk {
  return { id, sourceId: 's', title: 'T', text: id, charStart: 0, charEnd: id.length, index: 0 };
}

describe('VectorStore (cosine, IN-011)', () => {
  it('scores an identical vector highest (cosine 1)', () => {
    const chunks = [chunk('a'), chunk('b')];
    const vectors = [
      [1, 0, 0],
      [0, 1, 0],
    ];
    const store = new VectorStore(chunks, vectors);
    const scores = store.scores([1, 0, 0]);
    expect(scores.get(0)).toBeCloseTo(1, 5);
    expect(scores.get(1)).toBeCloseTo(0, 5);
  });

  it('scores an orthogonal vector at 0 and an opposite vector negative', () => {
    const chunks = [chunk('a')];
    const store = new VectorStore(chunks, [[1, 0]]);
    expect(store.scores([0, 1]).get(0)).toBeCloseTo(0, 5);
    expect(store.scores([-1, 0]).get(0)).toBeCloseTo(-1, 5);
  });

  it('returns an empty map for an empty query vector', () => {
    const store = new VectorStore([chunk('a')], [[1, 0]]);
    expect(store.scores([])).toEqual(new Map());
  });

  it('skips vectors whose dimension does not match the query', () => {
    const chunks = [chunk('a'), chunk('b')];
    const store = new VectorStore(chunks, [
      [1, 0, 0],
      [1, 0], // wrong dimension
    ]);
    const scores = store.scores([1, 0, 0]);
    expect(scores.has(0)).toBe(true);
    expect(scores.has(1)).toBe(false);
  });

  it('throws when chunks and vectors lengths differ', () => {
    expect(
      () =>
        new VectorStore(
          [chunk('a')],
          [
            [1, 0],
            [0, 1],
          ]
        )
    ).toThrow();
  });

  it('exposes size and chunkAt', () => {
    const store = new VectorStore(
      [chunk('a'), chunk('b')],
      [
        [1, 0],
        [0, 1],
      ]
    );
    expect(store.size).toBe(2);
    expect(store.chunkAt(1)!.id).toBe('b');
  });
});
