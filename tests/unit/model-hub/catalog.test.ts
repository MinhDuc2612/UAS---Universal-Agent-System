import { describe, expect, it } from 'vitest';
import { Catalog, type CatalogSource } from '../../../src/intelligence/model-hub/catalog.js';
import type { CatalogModel } from '../../../src/intelligence/model-hub/types.js';

function model(partial: Partial<CatalogModel> & { id: string }): CatalogModel {
  return {
    name: partial.id,
    source: 'test',
    ...partial,
  };
}

function source(id: string, models: CatalogModel[]): CatalogSource {
  return { id, list: async () => models };
}

describe('Catalog (LMH-001)', () => {
  it('searches by name substring across sources', async () => {
    const catalog = new Catalog()
      .addSource(source('a', [model({ id: 'llama3.1:8b' }), model({ id: 'gemma2:2b' })]))
      .addSource(source('b', [model({ id: 'llama3.2:70b' })]));
    const results = await catalog.search({ query: 'llama' });
    expect(results.map((m) => m.id).sort()).toEqual(['llama3.1:8b', 'llama3.2:70b']);
  });

  it('filters by size range', async () => {
    const catalog = new Catalog().addSource(
      source('a', [model({ id: 'small', sizeBytes: 1_000 }), model({ id: 'big', sizeBytes: 10_000_000 })])
    );
    const results = await catalog.search({ minSizeBytes: 5_000_000, maxSizeBytes: 20_000_000 });
    expect(results.map((m) => m.id)).toEqual(['big']);
  });

  it('filters by format and quantization', async () => {
    const catalog = new Catalog().addSource(
      source('a', [
        model({ id: 'q4', format: 'gguf', quantization: { label: 'Q4_K_M', bits: 4 } }),
        model({ id: 'f16', format: 'safetensors', quantization: { label: 'F16', bits: 16 } }),
      ])
    );
    const gguf = await catalog.search({ format: 'gguf' });
    expect(gguf.map((m) => m.id)).toEqual(['q4']);
    const q4 = await catalog.search({ quantization: 'q4' });
    expect(q4.map((m) => m.id)).toEqual(['q4']);
  });

  it('filters by tags (all must match)', async () => {
    const catalog = new Catalog().addSource(
      source('a', [model({ id: 'vision', tags: ['llama', 'vision'] }), model({ id: 'text', tags: ['llama'] })])
    );
    const results = await catalog.search({ tags: ['llama', 'vision'] });
    expect(results.map((m) => m.id)).toEqual(['vision']);
  });

  it('dedupes by (source, id) and caps with limit', async () => {
    // The same (source, id) appears in two sources → deduped to one.
    const catalog = new Catalog()
      .addSource(source('a', [model({ id: 'm1', source: 'a' }), model({ id: 'm2', source: 'a' })]))
      .addSource(source('a2', [model({ id: 'm1', source: 'a' })]));
    const all = await catalog.search();
    expect(all.map((m) => m.id).sort()).toEqual(['m1', 'm2']);
    const limited = await catalog.search({ limit: 1 });
    expect(limited).toHaveLength(1);
  });

  it('skips a source that fails to list (does not break the search)', async () => {
    const failing: CatalogSource = {
      id: 'bad',
      list: async () => {
        throw new Error('down');
      },
    };
    const catalog = new Catalog().addSource(failing).addSource(source('ok', [model({ id: 'ok1' })]));
    const results = await catalog.search();
    expect(results.map((m) => m.id)).toEqual(['ok1']);
  });

  it('restricts to named sources', async () => {
    const catalog = new Catalog()
      .addSource(source('a', [model({ id: 'a1' })]))
      .addSource(source('b', [model({ id: 'b1' })]));
    const results = await catalog.search({}, ['b']);
    expect(results.map((m) => m.id)).toEqual(['b1']);
  });
});
