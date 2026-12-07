/**
 * UAS — Knowledge & retrieval shared types (IN-011).
 *
 * The knowledge base is a *local-first* retrieval layer: it ingests documents
 * (from files, the web, code, a database, an API — anything a `KnowledgeSource`
 * can read), chunks them, indexes them with a lexical (BM25) + vector (cosine)
 * hybrid, and answers questions with cited context (RAG).
 *
 * Everything works offline: the default embedder is a deterministic, dependency-
 * free hashing embedder, and the lexical index needs no model at all. A real
 * embedding model (or a hosted one) plugs in through the `Embedder` interface
 * with no core changes — the vector store and search stay the same.
 */
import type { UasId } from '../providers/interface.js';

/**
 * A source of documents to ingest. Implementations adapt a concrete origin
 * (a local directory, a web page, a database table, an API) to this contract.
 * `documents()` may hit the network (a web source) or not (a local file source)
 * — the knowledge base only calls the source you give it.
 */
export interface KnowledgeSource {
  /** Stable id for this source (used in citations + chunk ids). */
  readonly id: UasId;
  /** Human-readable name (shown in citations). */
  readonly name: string;
  /** The documents this source currently offers. */
  documents(): Promise<readonly KnowledgeDocument[]>;
}

/** A single document before chunking. */
export interface KnowledgeDocument {
  /** Source-scoped id (e.g. a file path, a URL, a row key). */
  readonly id: UasId;
  /** Human-readable title (used in citations + context labels). */
  readonly title: string;
  /** The full text to index. */
  readonly text: string;
  /** Optional free-form tags (e.g. `code`, `doc`, `web`). */
  readonly tags?: readonly string[];
}

/** A chunk of a document — the unit of retrieval. */
export interface Chunk {
  /** Stable chunk id: `<sourceId>#<index>`. */
  readonly id: UasId;
  /** The source this chunk came from. */
  readonly sourceId: UasId;
  /** The document title (from the source document). */
  readonly title: string;
  /** The chunk text. */
  readonly text: string;
  /** Position of this chunk within the original document. */
  readonly charStart: number;
  readonly charEnd: number;
  /** The chunk's ordinal position in its document. */
  readonly index: number;
  readonly tags?: readonly string[];
}

/** A persisted chunk record (the source of truth, rebuilt into the indexes). */
export interface StoredChunk extends Chunk {
  /** The knowledge source this chunk was ingested from (for source-scoped removal). */
  readonly ingestedFrom: string;
  /** The embedding vector (L2-normalized). */
  readonly vector: readonly number[];
  /** When the chunk was ingested (ISO timestamp). */
  readonly ingestedAt: string;
}

/**
 * The embedding function. Local-first: the default is a deterministic, offline
 * hashing embedder. A real model (local or hosted) implements this interface to
 * be used without changing the vector store or search.
 */
export interface Embedder {
  /** The embedding dimensionality. */
  readonly dimension: number;
  /** Embed a text into an L2-normalized vector of length `dimension`. */
  embed(text: string): readonly number[];
}

/** Options for a hybrid search. */
export interface SearchOptions {
  /** Maximum number of results. Defaults to 5. */
  readonly topK?: number;
  /**
   * Weight of the lexical (BM25) channel, in [0, 1]. The vector channel gets
   * `1 - alpha`. Defaults to 0.5 (equal weight).
   */
  readonly alpha?: number;
  /** Only chunks tagged with all of these tags (empty/omitted = all). */
  readonly tags?: readonly string[];
}

/** The result of a hybrid search for one chunk. */
export interface SearchResult {
  readonly chunk: Chunk;
  /** The combined hybrid score (higher = more relevant). */
  readonly score: number;
  /** The normalized lexical (BM25) score, in [0, 1]. */
  readonly lexicalScore: number;
  /** The normalized vector (cosine) score, in [0, 1]. */
  readonly vectorScore: number;
}

/** A citation pointing back to a retrieved chunk. */
export interface Citation {
  /** The 1-based position of this chunk in the RAG context. */
  readonly position: number;
  readonly chunkId: UasId;
  readonly sourceId: UasId;
  readonly title: string;
  /** The chunk's ordinal position in its document. */
  readonly chunkIndex: number;
  /** The combined relevance score of the chunk. */
  readonly score: number;
}

/** The result of a RAG `ask`. */
export interface RagResult {
  /** The model's answer text. */
  readonly answer: string;
  /** The citations for the context the answer was grounded in. */
  readonly citations: readonly Citation[];
  /** The retrieved chunks (in citation order). */
  readonly results: readonly SearchResult[];
}

/** Options for a RAG `ask`. */
export interface AskOptions {
  /** Number of chunks to ground the answer in. Defaults to 5. */
  readonly topK?: number;
  /** Hybrid-search weight (see `SearchOptions.alpha`). */
  readonly alpha?: number;
  /** An extra system-instruction preamble (defaults to a grounded-answer prompt). */
  readonly system?: string;
}
