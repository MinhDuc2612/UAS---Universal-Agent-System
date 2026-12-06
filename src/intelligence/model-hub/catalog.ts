/**
 * UAS — Model catalog: discovery + search (LMH-001).
 *
 * A `CatalogSource` is an adapter to one model catalog (e.g. an Ollama
 * instance, a Hugging Face search, a local GGUF directory). The `Catalog`
 * aggregates sources and lets you search models by name, capability, and size.
 *
 * Local-first: sources are pluggable and may be offline (a local directory
 * source, a cached Ollama list). The catalog itself performs no network — it
 * only calls the sources you give it.
 */
import type { UasId } from '../providers/interface.js';
import type { CatalogModel } from './types.js';

/** A single model catalog the hub can search (LMH-001). */
export interface CatalogSource {
  readonly id: UasId;
  /** List the models this source currently offers. May hit the network. */
  list(): Promise<readonly CatalogModel[]>;
}

export interface SearchQuery {
  /** Case-insensitive substring match on id/name/tags. */
  readonly query?: string;
  /** Only models whose size is at least this many bytes. */
  readonly minSizeBytes?: number;
  /** Only models whose size is at most this many bytes. */
  readonly maxSizeBytes?: number;
  /** Only models with a parameter count at least this. */
  readonly minParameters?: number;
  /** Only models whose format matches. */
  readonly format?: CatalogModel['format'];
  /** Only models with a quantization label containing this (case-insensitive). */
  readonly quantization?: string;
  /** Only models tagged with all of these tags. */
  readonly tags?: readonly string[];
  /** Cap the number of results. */
  readonly limit?: number;
}

/**
 * Search models across one or more catalog sources (LMH-001).
 *
 * Results are deduplicated by (source, id) and sorted by id for determinism.
 * A source that fails to list is skipped (its models are simply absent) so one
 * down source does not break the whole search.
 */
export class Catalog {
  private readonly sources = new Map<UasId, CatalogSource>();

  /** Add (or replace) a catalog source. */
  addSource(source: CatalogSource): this {
    this.sources.set(source.id, source);
    return this;
  }

  /** The ids of the registered sources. */
  sourceIds(): readonly UasId[] {
    return [...this.sources.keys()];
  }

  /**
   * Search across all sources. `sources` optionally restricts which sources to
   * query (defaults to all).
   */
  async search(query: SearchQuery = {}, sources?: readonly UasId[]): Promise<readonly CatalogModel[]> {
    const selected =
      sources !== undefined
        ? [...this.sources.values()].filter((s) => sources.includes(s.id))
        : [...this.sources.values()];

    const results = await Promise.allSettled(selected.map((s) => s.list()));
    const seen = new Set<string>();
    const out: CatalogModel[] = [];
    for (const result of results) {
      if (result.status !== 'fulfilled') continue; // a down source contributes nothing
      for (const model of result.value) {
        const key = `${model.source}:${model.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        if (matches(model, query)) out.push(model);
      }
    }
    out.sort((a, b) => (a.source === b.source ? a.id.localeCompare(b.id) : a.source.localeCompare(b.source)));
    return query.limit !== undefined ? out.slice(0, query.limit) : out;
  }
}

function matches(model: CatalogModel, query: SearchQuery): boolean {
  if (query.query !== undefined) {
    const needle = query.query.toLowerCase();
    const haystack = [model.id, model.name, ...(model.tags ?? [])].join(' ').toLowerCase();
    if (!haystack.includes(needle)) return false;
  }
  if (query.minSizeBytes !== undefined && (model.sizeBytes ?? 0) < query.minSizeBytes) return false;
  if (query.maxSizeBytes !== undefined && (model.sizeBytes ?? 0) > query.maxSizeBytes) return false;
  if (query.minParameters !== undefined && (model.parameterCount ?? 0) < query.minParameters) return false;
  if (query.format !== undefined && model.format !== query.format) return false;
  if (query.quantization !== undefined) {
    const label = model.quantization?.label.toLowerCase() ?? '';
    if (!label.includes(query.quantization.toLowerCase())) return false;
  }
  if (query.tags !== undefined && query.tags.length > 0) {
    const tags = new Set((model.tags ?? []).map((t) => t.toLowerCase()));
    if (!query.tags.every((t) => tags.has(t.toLowerCase()))) return false;
  }
  return true;
}
