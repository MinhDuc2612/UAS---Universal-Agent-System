/**
 * UAS — Knowledge & retrieval barrel (IN-011).
 *
 * Public entry point for the knowledge base: the `KnowledgeBase` (ingestion +
 * hybrid search + RAG), the local-first `FileSource`, the offline
 * `HashingEmbedder`, and the chunking / lexical / vector / hybrid building
 * blocks.
 */
export { KnowledgeBase, type KnowledgeBaseOptions, type SourceRecord } from './knowledge-base.js';
export { FileSource, type FileSourceOptions } from './file-source.js';
export { HashingEmbedder, createLocalEmbedder } from './embedder.js';
export { chunkDocument, type ChunkOptions } from './chunker.js';
export { LexicalIndex } from './lexical.js';
export { VectorStore } from './vector-store.js';
export { hybridSearch, type HybridOptions } from './hybrid.js';
export { ask } from './rag.js';
export type {
  AskOptions,
  Citation,
  Chunk,
  Embedder,
  KnowledgeDocument,
  KnowledgeSource,
  RagResult,
  SearchOptions,
  SearchResult,
  StoredChunk,
} from './types.js';
