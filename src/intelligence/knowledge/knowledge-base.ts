/**
 * UAS — Knowledge base (IN-011).
 *
 * The local-first knowledge & retrieval layer. It:
 * - ingests documents from pluggable `KnowledgeSource`s (files, web, code, DB,
 *   API — anything a source can read),
 * - chunks + embeds them (local-first: the default embedder is offline),
 * - stores the chunks in the shared `StorageBackend` (survives restarts),
 * - answers `search` with a lexical (BM25) + vector (cosine) hybrid,
 * - answers `ask` with a grounded, cited RAG result.
 *
 * Local-first: ingestion of a local source, chunking, embedding (default), and
 * search all work offline. The network is only used when a source (e.g. a web
 * source) or a hosted embedder/model asks for it.
 */
import type { StorageBackend } from '../../runtime/storage/index.js';
import type { InferenceEngine } from '../../runtime/agent-loop.js';
import { createLocalEmbedder } from './embedder.js';
import { chunkDocument, type ChunkOptions } from './chunker.js';
import { LexicalIndex } from './lexical.js';
import { VectorStore } from './vector-store.js';
import { hybridSearch } from './hybrid.js';
import { ask as ragAsk } from './rag.js';
import type {
  AskOptions,
  Embedder,
  KnowledgeSource,
  RagResult,
  SearchOptions,
  SearchResult,
  StoredChunk,
} from './types.js';

const CHUNK_PREFIX = 'knowledge/chunk/';
const SOURCE_PREFIX = 'knowledge/source/';

/** A persisted source record. */
export interface SourceRecord {
  readonly id: string;
  readonly name: string;
  readonly ingestedAt: string;
  readonly chunkCount: number;
}

export interface KnowledgeBaseOptions {
  /** The storage backend for the chunk + source records. */
  readonly storage: StorageBackend;
  /** The embedder. Defaults to the offline `HashingEmbedder`. */
  readonly embedder?: Embedder;
  /** Chunking options (size, overlap). */
  readonly chunk?: ChunkOptions;
}

/**
 * The local-first knowledge base (IN-011).
 */
export class KnowledgeBase {
  private readonly storage: StorageBackend;
  private readonly embedder: Embedder;
  private readonly chunkOptions: ChunkOptions;
  private readonly sources = new Map<string, KnowledgeSource>();

  constructor(options: KnowledgeBaseOptions) {
    this.storage = options.storage;
    this.embedder = options.embedder ?? createLocalEmbedder();
    this.chunkOptions = options.chunk ?? {};
  }

  /** Add (or replace) a knowledge source. */
  addSource(source: KnowledgeSource): this {
    this.sources.set(source.id, source);
    return this;
  }

  /** The ids of registered sources. */
  sourceIds(): readonly string[] {
    return [...this.sources.keys()];
  }

  /**
   * Ingest one source (or all registered sources when omitted). Fetches each
   * source's documents, chunks + embeds them, and stores the chunks. Re-ingesting
   * a source replaces its prior chunks (a source is re-indexed as a unit).
   *
   * Returns the number of chunks stored.
   */
  async ingest(sourceId?: string): Promise<number> {
    const selected =
      sourceId !== undefined
        ? [this.sources.get(sourceId)].filter((s): s is KnowledgeSource => s !== undefined)
        : [...this.sources.values()];

    let total = 0;
    for (const source of selected) {
      const documents = await source.documents();
      // Remove this source's prior chunks so a re-ingest is a clean replace.
      this.removeSourceChunks(source.id);

      let count = 0;
      for (const document of documents) {
        for (const chunk of chunkDocument(document, this.chunkOptions)) {
          const vector = this.embedder.embed(chunk.text);
          const stored: StoredChunk = {
            ...chunk,
            ingestedFrom: source.id,
            vector,
            ingestedAt: new Date().toISOString(),
          };
          this.storage.set(CHUNK_PREFIX + chunk.id, stored);
          count++;
        }
      }

      this.storage.set(SOURCE_PREFIX + source.id, {
        id: source.id,
        name: source.name,
        ingestedAt: new Date().toISOString(),
        chunkCount: count,
      } satisfies SourceRecord);
      total += count;
    }
    return total;
  }

  /**
   * Hybrid search over the stored chunks.
   *
   * Builds the lexical + vector indexes from the stored chunks, embeds the
   * query, and fuses the two channels. Works offline (local embedder + in-memory
   * indexes).
   */
  search(query: string, options: SearchOptions = {}): SearchResult[] {
    const chunks = this.loadChunks(options.tags);
    if (chunks.length === 0) return [];

    const vectors = chunks.map((c) => c.vector);
    const lexical = new LexicalIndex(chunks).scores(query);
    const vector = new VectorStore(chunks, vectors).scores(this.embedder.embed(query));
    return hybridSearch(chunks, lexical, vector, {
      ...(options.alpha !== undefined ? { alpha: options.alpha } : {}),
      ...(options.topK !== undefined ? { topK: options.topK } : {}),
    });
  }

  /**
   * Ask a question, grounded in the retrieved knowledge (RAG). Returns the
   * answer + citations. The model is injected; retrieval is local.
   */
  async ask(query: string, engine: InferenceEngine, model: string, options: AskOptions = {}): Promise<RagResult> {
    const results = this.search(query, {
      ...(options.topK !== undefined ? { topK: options.topK } : {}),
      ...(options.alpha !== undefined ? { alpha: options.alpha } : {}),
    });
    return ragAsk(query, results, engine, model, {
      ...(options.topK !== undefined ? { topK: options.topK } : {}),
      ...(options.system !== undefined ? { system: options.system } : {}),
    });
  }

  /** All stored chunks (optionally tag-filtered), in stable id order. */
  listChunks(tags?: readonly string[]): readonly StoredChunk[] {
    return this.loadChunks(tags);
  }

  /** The stored source records. */
  listSources(): readonly SourceRecord[] {
    const out: SourceRecord[] = [];
    for (const key of this.storage.keys(SOURCE_PREFIX)) {
      const record = this.storage.get<SourceRecord>(key);
      if (record !== undefined) out.push(record);
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Remove a source's record + chunks. Returns the number of chunks removed. */
  removeSource(sourceId: string): number {
    const removed = this.removeSourceChunks(sourceId);
    this.storage.delete(SOURCE_PREFIX + sourceId);
    return removed;
  }

  /** Remove all knowledge (chunks + sources). */
  clear(): void {
    for (const key of this.storage.keys('knowledge/')) this.storage.delete(key);
  }

  // ── internals ──────────────────────────────────────────────────────────────

  /** Load stored chunks, optionally filtered to those tagged with all `tags`. */
  private loadChunks(tags?: readonly string[]): StoredChunk[] {
    const out: StoredChunk[] = [];
    for (const key of this.storage.keys(CHUNK_PREFIX)) {
      const chunk = this.storage.get<StoredChunk>(key);
      if (chunk === undefined) continue;
      if (tags !== undefined && tags.length > 0) {
        const chunkTags = new Set((chunk.tags ?? []).map((t) => t.toLowerCase()));
        if (!tags.every((t) => chunkTags.has(t.toLowerCase()))) continue;
      }
      out.push(chunk);
    }
    out.sort((a, b) => a.id.localeCompare(b.id));
    return out;
  }

  /** Remove a source's chunks (by the `ingestedFrom` field). */
  private removeSourceChunks(sourceId: string): number {
    let removed = 0;
    for (const key of this.storage.keys(CHUNK_PREFIX)) {
      const chunk = this.storage.get<StoredChunk>(key);
      if (chunk !== undefined && chunk.ingestedFrom === sourceId && this.storage.delete(key)) removed++;
    }
    return removed;
  }
}
