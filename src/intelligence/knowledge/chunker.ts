/**
 * UAS — Chunking (IN-011).
 *
 * Splits a document's text into overlapping, paragraph-aware chunks. The
 * chunk is the unit of retrieval: small enough to be a precise answer, large
 * enough to carry context. Overlap keeps sentences that straddle a boundary
 * from being split across two chunks.
 *
 * Pure and dependency-free: no I/O, no model. Deterministic for a given input.
 */
import type { Chunk, KnowledgeDocument } from './types.js';

export interface ChunkOptions {
  /** Target chunk size in characters. Defaults to 800. */
  readonly size?: number;
  /** Overlap between consecutive chunks in characters. Defaults to 100. */
  readonly overlap?: number;
}

/**
 * Split a document into chunks.
 *
 * Strategy: prefer paragraph boundaries (blank lines) when a paragraph fits;
 * otherwise break at the last sentence/word boundary before the size limit.
 * Consecutive chunks overlap by `overlap` characters so context is not lost at
 * the seam.
 */
export function chunkDocument(document: KnowledgeDocument, options: ChunkOptions = {}): Chunk[] {
  const size = options.size ?? 800;
  const overlap = Math.min(options.overlap ?? 100, Math.max(1, size - 1));
  const text = document.text;
  if (text.trim().length === 0) return [];

  const boundaries = findBoundaries(text);
  const chunks: Chunk[] = [];
  let start = 0;
  let index = 0;

  while (start < text.length) {
    // If the remainder fits within the size limit, take it all (one final chunk).
    const limit = start + size;
    const end = limit >= text.length ? text.length : findBoundaryAtOrBefore(boundaries, limit);

    const chunkText = text.slice(start, end);
    chunks.push({
      id: `${document.id}#${index}`,
      sourceId: document.id,
      title: document.title,
      text: chunkText,
      charStart: start,
      charEnd: end,
      index,
      ...(document.tags !== undefined ? { tags: document.tags } : {}),
    });
    index++;

    if (end >= text.length) break;
    // Advance with overlap: the next chunk starts ~`overlap` chars before `end`,
    // snapping to a natural boundary when one is available (so we do not re-chunk
    // mid-word); otherwise it steps by the non-overlapping portion (guaranteed
    // forward progress, no infinite loop on boundary-free text).
    const target = end - overlap;
    const snapped = findBoundaryAtOrBefore(boundaries, target);
    start = Math.max(start + 1, snapped > start ? snapped : target);
  }

  return chunks;
}

/**
 * Candidate break points: positions after a paragraph break, sentence end, or
 * space — sorted ascending. Breaking at these keeps chunks on natural seams.
 */
function findBoundaries(text: string): number[] {
  const points = new Set<number>();
  // Paragraph breaks (blank line).
  for (const m of text.matchAll(/\n\s*\n/g)) {
    points.add(m.index! + m[0].length);
  }
  // Sentence ends.
  for (const m of text.matchAll(/[.!?]\s/g)) {
    points.add(m.index! + m[0].length);
  }
  // Spaces (last resort, so we never cut mid-word).
  for (const m of text.matchAll(/ /g)) {
    points.add(m.index! + 1);
  }
  return [...points].sort((a, b) => a - b);
}

/** The largest boundary <= `target`, or `target` if none. */
function findBoundaryAtOrBefore(boundaries: readonly number[], target: number): number {
  // Binary search for the last boundary <= target.
  let lo = 0;
  let hi = boundaries.length - 1;
  let result = 0;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    const b = boundaries[mid]!;
    if (b <= target) {
      result = b;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return result;
}
