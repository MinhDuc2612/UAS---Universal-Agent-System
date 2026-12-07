/**
 * UAS — Vector store (IN-011).
 *
 * The vector half of the hybrid search: cosine similarity over L2-normalized
 * embedding vectors. Because the vectors are normalized, cosine similarity is
 * just a dot product (cheap, no per-query normalization).
 *
 * Pure in-memory: build it from a set of embedded chunks, then `search` a query
 * vector. No I/O, no model — the embedder is applied by the caller.
 */
import type { Chunk } from './types.js';

/**
 * An in-memory vector index over a set of chunks.
 */
export class VectorStore {
  private readonly chunks: readonly Chunk[];
  private readonly vectors: readonly (readonly number[])[];

  constructor(chunks: readonly Chunk[], vectors: readonly (readonly number[])[]) {
    if (chunks.length !== vectors.length) {
      throw new Error(`VectorStore: chunks (${chunks.length}) and vectors (${vectors.length}) must match`);
    }
    this.chunks = chunks;
    this.vectors = vectors;
  }

  /** The number of indexed chunks. */
  get size(): number {
    return this.chunks.length;
  }

  /**
   * Cosine similarity (dot product of normalized vectors) between `query` and
   * every chunk. Returns a map of chunk index → score in [-1, 1].
   */
  scores(query: readonly number[]): Map<number, number> {
    if (this.chunks.length === 0 || query.length === 0) return new Map();
    const out = new Map<number, number>();
    for (let i = 0; i < this.chunks.length; i++) {
      const v = this.vectors[i]!;
      if (v.length !== query.length) continue; // dimension mismatch → skip
      let dot = 0;
      for (let j = 0; j < query.length; j++) dot += query[j]! * v[j]!;
      out.set(i, dot);
    }
    return out;
  }

  /** The chunk at an index (for resolving a score map). */
  chunkAt(index: number): Chunk | undefined {
    return this.chunks[index];
  }
}
