/**
 * UAS — RAG (retrieval-augmented generation) (IN-011).
 *
 * `ask` grounds a model answer in retrieved knowledge: it hybrid-searches the
 * knowledge base for the most relevant chunks, builds a cited context block,
 * and asks the model to answer *only* from that context. The result carries the
 * citations so the answer is traceable back to its sources.
 *
 * The model is injected (`InferenceEngine`), so this works with any provider
 * adapter, the model router, or a mock in tests. It is offline-safe: the
 * retrieval is local; only the final answer call may use a model.
 */
import type { InferenceEngine } from '../../runtime/agent-loop.js';
import type { ChatMessage } from '../providers/interface.js';
import type { Citation, RagResult, SearchResult } from './types.js';

/** The default system prompt for a grounded answer. */
const DEFAULT_SYSTEM =
  'You are a precise assistant. Answer the question using ONLY the provided context. ' +
  'If the context does not contain the answer, say so plainly. Cite the context by its ' +
  '[n] markers where you use a fact. Do not invent facts.';

/**
 * Ask a question, grounded in the retrieved chunks.
 *
 * @param query       The user's question.
 * @param results     The retrieved chunks (from `KnowledgeBase.search`).
 * @param engine      The inference engine that produces the answer.
 * @param model       The model id to request.
 * @param options     topK / system overrides.
 */
export async function ask(
  query: string,
  results: readonly SearchResult[],
  engine: InferenceEngine,
  model: string,
  options: { readonly topK?: number; readonly system?: string } = {}
): Promise<RagResult> {
  const topK = options.topK ?? 5;
  const top = results.slice(0, topK);
  const citations = top.map((r, i) => toCitation(r, i));

  // No context retrieved → do not call the model; answer that nothing matched.
  if (top.length === 0) {
    return {
      answer: 'No relevant knowledge was found for this question.',
      citations: [],
      results: [],
    };
  }

  const context = top
    .map((r, i) => `[${i + 1}] ${r.chunk.title} (${r.chunk.id}):\n${r.chunk.text}`)
    .join('\n\n---\n\n');

  const messages: ChatMessage[] = [
    {
      role: 'system',
      content: [{ type: 'text', text: options.system ?? DEFAULT_SYSTEM }],
    },
    {
      role: 'user',
      content: [{ type: 'text', text: `Context:\n${context}\n\nQuestion: ${query}` }],
    },
  ];

  const response = await engine.chat({ model, messages });
  const answer = response.content
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('')
    .trim();

  return { answer, citations, results: top };
}

/** Build a citation for a result at a 1-based position. */
function toCitation(result: SearchResult, zeroBasedIndex: number): Citation {
  return {
    position: zeroBasedIndex + 1,
    chunkId: result.chunk.id,
    sourceId: result.chunk.sourceId,
    title: result.chunk.title,
    chunkIndex: result.chunk.index,
    score: result.score,
  };
}
