import { describe, expect, it } from 'vitest';
import { HashingEmbedder, createLocalEmbedder } from '../../../src/intelligence/knowledge/embedder.js';

describe('HashingEmbedder (IN-011, local-first)', () => {
  it('produces a vector of the requested dimension', () => {
    const e = new HashingEmbedder(128);
    const v = e.embed('hello world');
    expect(v).toHaveLength(128);
  });

  it('is deterministic (same text → same vector)', () => {
    const e = new HashingEmbedder(64);
    const a = e.embed('the quick brown fox');
    const b = e.embed('the quick brown fox');
    expect(a).toEqual(b);
  });

  it('is L2-normalized (unit length)', () => {
    const e = new HashingEmbedder(256);
    const v = e.embed('some meaningful text about retrieval');
    const norm = Math.sqrt(v.reduce((s, x) => s + x * x, 0));
    expect(norm).toBeCloseTo(1, 5);
  });

  it('gives a higher cosine to a more similar text', () => {
    const e = new HashingEmbedder(512);
    const q = e.embed('local model hub download');
    const close = e.embed('the model hub downloads local models');
    const far = e.embed('the weather is sunny today');
    const cos = (a: readonly number[], b: readonly number[]) => a.reduce((s, x, i) => s + x * b[i]!, 0);
    expect(cos(q, close)).toBeGreaterThan(cos(q, far));
  });

  it('returns a zero vector for empty / no-token text', () => {
    const e = new HashingEmbedder(64);
    const v = e.embed('   ');
    expect(v.every((x) => x === 0)).toBe(true);
  });

  it('rejects a dimension below 8', () => {
    expect(() => new HashingEmbedder(4)).toThrow();
  });

  it('createLocalEmbedder returns a working embedder', () => {
    const e = createLocalEmbedder();
    expect(e.dimension).toBe(256);
    expect(e.embed('abc')).toHaveLength(256);
  });
});
