import { describe, expect, it } from 'vitest';
import { chunkDocument } from '../../../src/intelligence/knowledge/chunker.js';
import type { KnowledgeDocument } from '../../../src/intelligence/knowledge/types.js';

function doc(text: string, id = 'doc1'): KnowledgeDocument {
  return { id, title: 'Doc', text };
}

describe('chunkDocument (IN-011)', () => {
  it('returns no chunks for empty/whitespace text', () => {
    expect(chunkDocument(doc(''))).toHaveLength(0);
    expect(chunkDocument(doc('   \n  '))).toHaveLength(0);
  });

  it('returns a single chunk for short text', () => {
    const chunks = chunkDocument(doc('a short paragraph'), { size: 800 });
    expect(chunks).toHaveLength(1);
    expect(chunks[0]!.text).toBe('a short paragraph');
    expect(chunks[0]!.index).toBe(0);
    expect(chunks[0]!.charStart).toBe(0);
    expect(chunks[0]!.charEnd).toBe('a short paragraph'.length);
  });

  it('splits long text into multiple chunks that cover the whole document', () => {
    const text = Array.from({ length: 50 }, (_, i) => `Sentence ${i} is here.`).join(' ');
    const chunks = chunkDocument(doc(text), { size: 100, overlap: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    // The first chunk starts at 0 and the last ends at the document end.
    expect(chunks[0]!.charStart).toBe(0);
    expect(chunks[chunks.length - 1]!.charEnd).toBe(text.length);
    // Indices are contiguous.
    chunks.forEach((c, i) => expect(c.index).toBe(i));
  });

  it('each chunk is within the size limit (plus a small tolerance)', () => {
    const text = Array.from({ length: 100 }, (_, i) => `word${i}`).join(' ');
    const chunks = chunkDocument(doc(text), { size: 50, overlap: 10 });
    for (const c of chunks) {
      expect(c.text.length).toBeLessThanOrEqual(60); // size + tolerance for a word seam
    }
  });

  it('overlaps consecutive chunks', () => {
    const text = Array.from({ length: 40 }, (_, i) => `token${i}`).join(' ');
    const chunks = chunkDocument(doc(text), { size: 60, overlap: 20 });
    if (chunks.length > 1) {
      const a = chunks[0]!;
      const b = chunks[1]!;
      // The next chunk starts before the previous one ends (overlap).
      expect(b.charStart).toBeLessThan(a.charEnd);
    }
  });

  it('carries the source id, title, and tags onto each chunk', () => {
    const chunks = chunkDocument(
      { id: 'src#42', title: 'Title', text: 'hello there friend', tags: ['code'] },
      { size: 800 }
    );
    expect(chunks[0]!.id).toBe('src#42#0');
    expect(chunks[0]!.sourceId).toBe('src#42');
    expect(chunks[0]!.title).toBe('Title');
    expect(chunks[0]!.tags).toEqual(['code']);
  });

  it('handles a single very long line without infinite looping', () => {
    const text = 'x'.repeat(1000);
    const chunks = chunkDocument(doc(text), { size: 100, overlap: 20 });
    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks[chunks.length - 1]!.charEnd).toBe(1000);
  });
});
