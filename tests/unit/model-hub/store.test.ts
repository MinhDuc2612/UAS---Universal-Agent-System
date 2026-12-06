import { describe, expect, it } from 'vitest';
import { InMemoryBackend } from '../../../src/runtime/storage/index.js';
import { ModelStore } from '../../../src/intelligence/model-hub/store.js';
import type { CatalogModel } from '../../../src/intelligence/model-hub/types.js';

function model(partial: Partial<CatalogModel> & { id: string }): CatalogModel {
  return { name: partial.id, source: 'ollama', ...partial };
}

describe('ModelStore (LMH-003, LMH-004)', () => {
  it('registers and lists a model with format + quantization', () => {
    const store = new ModelStore(new InMemoryBackend());
    const m = store.register(
      model({
        id: 'llama3.1:8b',
        format: 'gguf',
        quantization: { label: 'Q4_K_M', bits: 4 },
        sizeBytes: 4_900_000_000,
      }),
      '/models/llama3.1:8b.gguf'
    );
    expect(m.version).toBe('8b'); // derived from the :tag
    expect(m.format).toBe('gguf');
    expect(m.quantization?.label).toBe('Q4_K_M');
    expect(store.list()).toHaveLength(1);
  });

  it('tracks multiple versions of the same model (coexist)', () => {
    const store = new ModelStore(new InMemoryBackend());
    store.register(model({ id: 'llama3.1:8b' }), '/models/v1');
    store.register(model({ id: 'llama3.1:8b-instruct-fp16' }), '/models/v2', { version: 'fp16' });
    // Same id, different version → both coexist.
    store.register(model({ id: 'llama3.1:8b' }), '/models/v2b', { version: 'fp16' });
    const versions = store.versions('ollama', 'llama3.1:8b');
    expect(versions).toContain('8b');
    expect(versions).toContain('fp16');
  });

  it('refuses to overwrite an existing version unless replace is set', () => {
    const store = new ModelStore(new InMemoryBackend());
    store.register(model({ id: 'm:1' }), '/a');
    expect(() => store.register(model({ id: 'm:1' }), '/b')).toThrow(/already registered/);
    const replaced = store.register(model({ id: 'm:1' }), '/b', { replace: true });
    expect(replaced.path).toBe('/b');
    expect(store.versions('ollama', 'm:1')).toEqual(['1']);
  });

  it('removes a model record and reports existence', () => {
    const store = new ModelStore(new InMemoryBackend());
    store.register(model({ id: 'm:1' }), '/a');
    expect(store.remove('ollama', 'm:1', '1')).toBe(true);
    expect(store.remove('ollama', 'm:1', '1')).toBe(false);
    expect(store.list()).toHaveLength(0);
  });

  it('persists across storage instances (SQLite-style durability)', () => {
    const backend = new InMemoryBackend();
    const store = new ModelStore(backend);
    store.register(model({ id: 'm:1' }), '/a');
    // A fresh store over the same backend sees the record.
    const store2 = new ModelStore(backend);
    expect(store2.get('ollama', 'm:1', '1')?.path).toBe('/a');
  });

  it('updates loaded state without losing other fields', () => {
    const store = new ModelStore(new InMemoryBackend());
    store.register(model({ id: 'm:1', sizeBytes: 123 }), '/a');
    store.setLoaded('ollama', 'm:1', '1', true);
    const m = store.get('ollama', 'm:1', '1');
    expect(m?.loaded).toBe(true);
    expect(m?.sizeBytes).toBe(123);
  });
});
