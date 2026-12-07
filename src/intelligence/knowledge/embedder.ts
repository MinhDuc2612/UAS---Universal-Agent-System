/**
 * UAS — Embedding (IN-011).
 *
 * Local-first: the default `HashingEmbedder` is a deterministic, dependency-free
 * hashing embedder. It needs no model, no network, and no GPU — it works fully
 * offline. It is a *lexical* embedding (a feature-hashing bag-of-words), so it
 * is a reasonable vector signal for short, keyword-heavy text; it is not a
 * semantic model.
 *
 * A real embedding model (a local GGUF via the Model Hub, or a hosted endpoint)
 * plugs in by implementing the `Embedder` interface — the vector store and
 * hybrid search do not change.
 */
import type { Embedder } from './types.js';

/**
 * A deterministic, offline, dependency-free embedding function.
 *
 * It tokenizes on word boundaries, hashes each token (and bigram) into one of
 * `dimension` buckets with a signed weight, and L2-normalizes the result. The
 * same text always yields the same vector, so the index is reproducible and
 * offline.
 */
export class HashingEmbedder implements Embedder {
  constructor(readonly dimension: number = 256) {
    if (dimension < 8) throw new Error('HashingEmbedder: dimension must be >= 8');
  }

  embed(text: string): readonly number[] {
    const vec = new Array<number>(this.dimension).fill(0);
    const tokens = tokenize(text);
    for (let i = 0; i < tokens.length; i++) {
      const token = tokens[i]!;
      // Unigram.
      addFeature(vec, this.dimension, token, 1);
      // Bigram (captures a little local order, cheaply).
      if (i + 1 < tokens.length) {
        addFeature(vec, this.dimension, `${token}_${tokens[i + 1]}`, 0.5);
      }
    }
    return normalize(vec);
  }
}

/** The default local-first embedder (offline, deterministic). */
export function createLocalEmbedder(dimension: number = 256): Embedder {
  return new HashingEmbedder(dimension);
}

/** Lowercase word tokens (Unicode-aware). */
function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length > 0);
}

/** Add a weighted feature to the vector via a signed hash bucket. */
function addFeature(vec: number[], dimension: number, feature: string, weight: number): void {
  const hash = fnv1a(feature);
  const bucket = hash % dimension;
  // The high bit of the hash decides the sign, so the feature is not always
  // positive (this is what makes the vectors carry contrast, not just magnitude).
  const sign = (hash & 0x80000000) === 0 ? 1 : -1;
  vec[bucket]! += sign * weight;
}

/** 32-bit FNV-1a hash (deterministic, no allocation). */
function fnv1a(str: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** L2-normalize in place; a zero vector stays zero. */
function normalize(vec: number[]): number[] {
  let norm = 0;
  for (const v of vec) norm += v * v;
  norm = Math.sqrt(norm);
  if (norm === 0) return vec;
  for (let i = 0; i < vec.length; i++) vec[i] = vec[i]! / norm;
  return vec;
}
