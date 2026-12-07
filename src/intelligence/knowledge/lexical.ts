/**
 * UAS — Lexical (BM25) index (IN-011).
 *
 * A classic Okapi BM25 ranking over the chunk corpus. It is the lexical half of
 * the hybrid search: precise for keyword/exact-term matches, needs no model,
 * and works fully offline.
 *
 * Pure in-memory: build it from a set of chunks, then `search` a query. No I/O.
 */
import type { Chunk } from './types.js';

/** BM25 tuning constant (term-frequency saturation). */
const K1 = 1.2;
/** BM25 tuning constant (document-length normalization). */
const B = 0.75;

/**
 * An in-memory BM25 index over a set of chunks.
 */
export class LexicalIndex {
  private readonly chunks: readonly Chunk[];
  /** term → document frequency (how many chunks contain the term). */
  private readonly df = new Map<string, number>();
  /** chunk index → { term → term frequency }. */
  private readonly termFreqs: Array<Map<string, number>> = [];
  /** chunk index → total term count (for length normalization). */
  private readonly lengths: number[] = [];
  private readonly avgLength: number;

  constructor(chunks: readonly Chunk[]) {
    this.chunks = chunks;
    for (const chunk of chunks) {
      const terms = tokenize(chunk.text);
      const freq = new Map<string, number>();
      for (const term of terms) freq.set(term, (freq.get(term) ?? 0) + 1);
      this.termFreqs.push(freq);
      this.lengths.push(terms.length);
    }
    // Document frequencies.
    for (const freq of this.termFreqs) {
      for (const term of freq.keys()) this.df.set(term, (this.df.get(term) ?? 0) + 1);
    }
    const total = this.lengths.reduce((a, b) => a + b, 0);
    this.avgLength = this.chunks.length > 0 ? total / this.chunks.length : 0;
  }

  /** The number of indexed chunks. */
  get size(): number {
    return this.chunks.length;
  }

  /**
   * Score every chunk against a query. Returns a map of chunk index → BM25
   * score (only chunks with a score > 0 are present).
   */
  scores(query: string): Map<number, number> {
    const queryTerms = [...new Set(tokenize(query))];
    if (queryTerms.length === 0 || this.chunks.length === 0) return new Map();
    const n = this.chunks.length;
    const out = new Map<number, number>();

    for (let i = 0; i < n; i++) {
      const freq = this.termFreqs[i]!;
      const len = this.lengths[i]!;
      let score = 0;
      for (const term of queryTerms) {
        const tf = freq.get(term);
        if (tf === undefined) continue;
        const df = this.df.get(term) ?? 0;
        // IDF (Lucene-style, clamped to be non-negative).
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        const norm = K1 * (1 - B + (B * len) / (this.avgLength || 1));
        score += idf * ((tf * (K1 + 1)) / (tf + norm));
      }
      if (score > 0) out.set(i, score);
    }
    return out;
  }

  /** The chunk at an index (for resolving a score map). */
  chunkAt(index: number): Chunk | undefined {
    return this.chunks[index];
  }
}

/** Lowercase word tokens (shared shape with the embedder). */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length > 0);
}
