/**
 * UAS — Hybrid search (IN-011).
 *
 * Fuses the lexical (BM25) and vector (cosine) channels into one ranked result
 * set. Each channel is normalized to [0, 1], then combined as a weighted sum:
 * `alpha * lexical + (1 - alpha) * vector`.
 *
 * - Lexical: max-normalized over the candidates it scored (BM25 is unbounded).
 * - Vector: cosine in [-1, 1] mapped to [0, 1] (negative similarity → 0).
 *
 * Normalizing per-channel keeps the two channels on a comparable scale so
 * `alpha` is a meaningful blend. A chunk one channel does not match contributes
 * 0 from that channel.
 */
import type { Chunk, SearchResult } from './types.js';

export interface HybridOptions {
  /** Weight of the lexical channel, in [0, 1]. Defaults to 0.5. */
  readonly alpha?: number;
  /** Maximum number of results. Defaults to 5. */
  readonly topK?: number;
}

/**
 * Combine two per-channel score maps (chunk index → raw score) into a single
 * ranked list of `SearchResult`s.
 *
 * @param chunks   The full chunk set (index-aligned with the score maps).
 * @param lexical  chunk index → raw BM25 score.
 * @param vector   chunk index → raw cosine score.
 * @param options  blend + cap.
 */
export function hybridSearch(
  chunks: readonly Chunk[],
  lexical: Map<number, number>,
  vector: Map<number, number>,
  options: HybridOptions = {}
): SearchResult[] {
  const alpha = clamp01(options.alpha ?? 0.5);
  const topK = options.topK ?? 5;

  // Union of candidate indices (a chunk matched by either channel).
  const candidate = new Set<number>([...lexical.keys(), ...vector.keys()]);
  if (candidate.size === 0) return [];

  // Max raw lexical score for normalization (a channel that scored nothing
  // normalizes everything to 0).
  const lexMax = maxOf(lexical.values());

  const results: SearchResult[] = [];
  for (const i of candidate) {
    const chunk = chunks[i];
    if (chunk === undefined) continue;
    const rawLex = lexical.get(i) ?? 0;
    const rawVec = vector.get(i) ?? 0;
    const lexicalScore = lexMax > 0 ? rawLex / lexMax : 0;
    const vectorScore = normCosine(rawVec);
    const score = alpha * lexicalScore + (1 - alpha) * vectorScore;
    results.push({ chunk, score, lexicalScore, vectorScore });
  }

  results.sort((a, b) => b.score - a.score || a.chunk.id.localeCompare(b.chunk.id));
  return results.slice(0, topK);
}

/** Map a cosine similarity in [-1, 1] to [0, 1] (negative → 0). */
function normCosine(cosine: number): number {
  return Math.max(0, (cosine + 1) / 2);
}

function maxOf(values: Iterable<number>): number {
  let max = 0;
  for (const v of values) if (v > max) max = v;
  return max;
}

function clamp01(x: number): number {
  return Math.min(1, Math.max(0, x));
}
