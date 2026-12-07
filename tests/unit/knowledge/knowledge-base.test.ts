import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { InMemoryBackend } from '../../../src/runtime/storage/index.js';
import { KnowledgeBase } from '../../../src/intelligence/knowledge/knowledge-base.js';
import { FileSource } from '../../../src/intelligence/knowledge/file-source.js';
import type { KnowledgeSource, KnowledgeDocument } from '../../../src/intelligence/knowledge/types.js';
import type { InferenceEngine } from '../../../src/runtime/agent-loop.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';

function source(id: string, docs: KnowledgeDocument[]): KnowledgeSource {
  return { id, name: id, documents: async () => docs };
}

function doc(id: string, title: string, text: string, tags?: string[]): KnowledgeDocument {
  return { id, title, text, ...(tags !== undefined ? { tags } : {}) };
}

function mockEngine(): InferenceEngine {
  return {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      return {
        model: request.model,
        content: [{ type: 'text', text: 'ok' }],
        stopReason: 'end',
        usage: { inputTokens: 1, outputTokens: 1 },
      };
    },
  };
}

describe('KnowledgeBase (IN-011)', () => {
  it('ingests a source and stores chunks', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(
      source('docs', [
        doc('a.md', 'A', 'The model hub downloads local models with checksums. '),
        doc('b.md', 'B', 'The dashboard shows live resource usage. '),
      ])
    );
    const count = await kb.ingest();
    expect(count).toBeGreaterThan(0);
    expect(kb.listChunks().length).toBe(count);
    const sources = kb.listSources();
    expect(sources).toHaveLength(1);
    expect(sources[0]!.id).toBe('docs');
    expect(sources[0]!.chunkCount).toBe(count);
  });

  it('search finds the relevant chunk', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(
      source('docs', [
        doc('a.md', 'Models', 'The model hub downloads local models with checksums and versions.'),
        doc('b.md', 'Dashboard', 'The dashboard shows live resource usage and cost.'),
        doc('c.md', 'Security', 'The sandbox confines file writes to the project root.'),
      ])
    );
    await kb.ingest();
    const results = kb.search('model hub download checksums', { topK: 3 });
    expect(results.length).toBeGreaterThan(0);
    expect(results[0]!.chunk.id).toBe('a.md#0');
    // Scores are in [0,1] and sorted desc.
    for (let i = 1; i < results.length; i++) {
      expect(results[i]!.score).toBeLessThanOrEqual(results[i - 1]!.score);
    }
    for (const r of results) {
      expect(r.score).toBeGreaterThanOrEqual(0);
      expect(r.score).toBeLessThanOrEqual(1);
    }
  });

  it('filters search by tags', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(
      source('docs', [
        doc('a.md', 'Code', 'function foo() { return 1; }', ['code']),
        doc('b.md', 'Doc', 'This is a plain document about retrieval.', ['doc']),
      ])
    );
    await kb.ingest();
    const codeOnly = kb.search('function foo', { tags: ['code'] });
    expect(codeOnly.every((r) => r.chunk.tags?.includes('code'))).toBe(true);
    expect(codeOnly.map((r) => r.chunk.id)).toEqual(['a.md#0']);
  });

  it('re-ingesting a source replaces its prior chunks', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(source('docs', [doc('a.md', 'A', 'first version of the text.')]));
    await kb.ingest();
    const before = kb.listChunks().length;

    // Replace the source with different content.
    kb.addSource(source('docs', [doc('a.md', 'A', 'a completely different second version.')]));
    await kb.ingest();
    const after = kb.listChunks();
    expect(after.length).toBe(before); // same number of docs → same chunk count
    expect(after[0]!.text).toContain('second version');
  });

  it('removes a source and its chunks', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(source('docs', [doc('a.md', 'A', 'some text here.')]));
    await kb.ingest();
    const removed = kb.removeSource('docs');
    expect(removed).toBeGreaterThan(0);
    expect(kb.listChunks()).toHaveLength(0);
    expect(kb.listSources()).toHaveLength(0);
  });

  it('clears all knowledge', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(source('a', [doc('a.md', 'A', 'text a.')]));
    kb.addSource(source('b', [doc('b.md', 'B', 'text b.')]));
    await kb.ingest();
    kb.clear();
    expect(kb.listChunks()).toHaveLength(0);
    expect(kb.listSources()).toHaveLength(0);
  });

  it('persists chunks across a new KnowledgeBase over the same storage', async () => {
    const storage = new InMemoryBackend();
    const kb1 = new KnowledgeBase({ storage });
    kb1.addSource(source('docs', [doc('a.md', 'A', 'the model hub downloads models.')]));
    await kb1.ingest();

    // A brand-new KB over the same storage sees the persisted chunks.
    const kb2 = new KnowledgeBase({ storage });
    expect(kb2.listChunks().length).toBe(kb1.listChunks().length);
    expect(kb2.search('model hub download')[0]!.chunk.id).toBe('a.md#0');
  });

  it('ask returns a grounded, cited answer', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    kb.addSource(
      source('docs', [
        doc('a.md', 'Models', 'The model hub downloads local models with checksums.'),
        doc('b.md', 'Dashboard', 'The dashboard shows live resource usage.'),
      ])
    );
    await kb.ingest();
    const res = await kb.ask('What does the model hub do?', mockEngine(), 'm');
    expect(res.answer).toBe('ok');
    expect(res.citations.length).toBeGreaterThan(0);
    expect(res.citations[0]!.chunkId).toBe('a.md#0');
    expect(res.citations[0]!.position).toBe(1);
  });

  it('ask on an empty knowledge base does not call the model', async () => {
    const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
    // No sources ingested → no chunks → no context → no model call.
    const res = await kb.ask('anything at all', mockEngine(), 'm');
    expect(res.answer).toMatch(/No relevant knowledge/);
    expect(res.citations).toHaveLength(0);
  });

  it('ingests a FileSource from a real directory', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-kb-'));
    try {
      writeFileSync(
        join(dir, 'readme.md'),
        '# Readme\n\nThe UAS knowledge base indexes local files for offline retrieval.'
      );
      writeFileSync(join(dir, 'notes.txt'), 'Notes: the hybrid search blends lexical and vector channels.');
      writeFileSync(join(dir, 'skip.js'), 'console.log("ignored by extension filter? no, js is included");');

      const kb = new KnowledgeBase({ storage: new InMemoryBackend() });
      kb.addSource(new FileSource({ dir, id: 'proj', name: 'Project' }));
      const count = await kb.ingest();
      expect(count).toBeGreaterThan(0);
      const ids = kb
        .listChunks()
        .map((c) => c.sourceId)
        .sort();
      expect(ids).toHaveLength(count);
      // All chunks come from the FileSource.
      expect(new Set(ids)).toEqual(new Set([join(dir, 'readme.md'), join(dir, 'notes.txt'), join(dir, 'skip.js')]));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('FileSource respects the extension filter', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-kb-'));
    try {
      writeFileSync(join(dir, 'a.md'), 'markdown content');
      writeFileSync(join(dir, 'b.bin'), 'binary content');
      const fs = new FileSource({ dir, id: 's' });
      const docs = await fs.documents();
      expect(docs.map((d) => d.id)).toEqual([join(dir, 'a.md')]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
