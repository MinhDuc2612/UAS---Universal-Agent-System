import { mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { InMemoryBackend } from '../../../src/runtime/storage/index.js';
import { ModelHub } from '../../../src/intelligence/model-hub/model-hub.js';
import type { CatalogSource } from '../../../src/intelligence/model-hub/catalog.js';
import type {
  CatalogModel,
  HubModel,
  InferenceConfig,
  ModelEngine,
} from '../../../src/intelligence/model-hub/types.js';
import type { FetchFn } from '../../../src/intelligence/providers/http.js';

let dir: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'uas-hub-'));
});
afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

function model(partial: Partial<CatalogModel> & { id: string }): CatalogModel {
  return { name: partial.id, source: 'ollama', ...partial };
}

/** A fetch that returns a fixed body (for the download test). */
function bodyFetch(bytes: Uint8Array): FetchFn {
  return async () =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(bytes);
          controller.close();
        },
      }),
      { status: 200, headers: { 'content-length': String(bytes.length) } }
    );
}

/** A fake engine recording load/unload calls. */
class FakeEngine implements ModelEngine {
  readonly id = 'fake';
  readonly loaded: string[] = [];
  readonly endpoint = 'http://127.0.0.1:9999/v1';
  readonly models: readonly HubModel[];
  constructor(models: HubModel[] = []) {
    this.models = models;
  }
  async list() {
    return this.models;
  }
  async load(id: string, _config?: InferenceConfig) {
    this.loaded.push(id);
  }
  async unload(id: string) {
    this.loaded.push(`unload:${id}`);
  }
  async status() {
    return this.models.filter((m) => m.loaded);
  }
  endpointUrl() {
    return this.endpoint;
  }
}

describe('ModelHub (IN-010)', () => {
  it('download() with register writes the file and records it in the store', async () => {
    const hub = new ModelHub({ storage: new InMemoryBackend() });
    const dest = join(dir, 'llama3.1:8b.gguf');
    const data = new TextEncoder().encode('weights');
    const result = await hub.download({
      model: model({ id: 'llama3.1:8b', url: 'http://x/m.gguf', sizeBytes: data.length }),
      destPath: dest,
      fetch: bodyFetch(data),
      register: true,
    });
    expect(result.sizeBytes).toBe(data.length);
    expect((await stat(dest)).size).toBe(data.length);
    const installed = hub.listInstalled();
    expect(installed).toHaveLength(1);
    expect(installed[0]?.id).toBe('llama3.1:8b');
    expect(installed[0]?.path).toBe(dest);
    expect(installed[0]?.version).toBe('8b');
    expect(hub.versions('ollama', 'llama3.1:8b')).toEqual(['8b']);
  });

  it('search() delegates to the catalog sources (LMH-001)', async () => {
    const source: CatalogSource = {
      id: 'local',
      list: async () => [model({ id: 'llama3.1:8b', source: 'local', sizeBytes: 4_900_000_000 })],
    };
    const hub = new ModelHub({ storage: new InMemoryBackend(), sources: [source] });
    const all = await hub.search();
    expect(all).toHaveLength(1);
    const found = await hub.search({ query: 'llama' });
    expect(found).toHaveLength(1);
    const none = await hub.search({ query: 'gemma' });
    expect(none).toHaveLength(0);
  });

  it('hardware() reports RAM/CPU and no GPU without a sampler (LMH-005)', () => {
    const hub = new ModelHub({ storage: new InMemoryBackend() });
    const hw = hub.hardware();
    expect(hw.ramTotalBytes).toBeGreaterThan(0);
    expect(hw.cpuCores).toBeGreaterThan(0);
    expect(hw.gpu).toBeUndefined();
  });

  it('estimateFit() is conservative: unknown size never claims a fit (LMH-005)', () => {
    const hub = new ModelHub({ storage: new InMemoryBackend() });
    const unknown = hub.estimateFit(model({ id: 'mystery' }));
    expect(unknown.fits).toBe(false);
    expect(unknown.reasons.join(' ')).toMatch(/unknown/);
  });

  it('estimateFit() fits a small model against RAM', () => {
    const hub = new ModelHub({ storage: new InMemoryBackend() });
    const fit = hub.estimateFit(model({ id: 'tiny', sizeBytes: 1_000_000 }));
    expect(fit.fits).toBe(true);
    expect(fit.placement).toBe('cpu');
    expect(fit.estimatedBytes).toBe(1_250_000); // 1.25 overhead
  });

  it('load/unload throw when no engine is configured (LMH-006)', async () => {
    const hub = new ModelHub({ storage: new InMemoryBackend() });
    expect(hub.engineId).toBeUndefined();
    await expect(hub.load('m')).rejects.toThrow(/No engine/);
    await expect(hub.unload('m')).rejects.toThrow(/No engine/);
  });

  it('load/unload delegate to the engine; endpoint() returns its URL (LMH-006/009)', async () => {
    const engine = new FakeEngine();
    const hub = new ModelHub({ storage: new InMemoryBackend(), engine });
    await hub.load('llama3.1:8b', { contextLength: 4096 });
    await hub.unload('llama3.1:8b');
    expect(engine.loaded).toEqual(['llama3.1:8b', 'unload:llama3.1:8b']);
    expect(hub.endpoint()).toBe('http://127.0.0.1:9999/v1');
  });

  it('overview() combines installed + engine models + resources + endpoint (LMH-003/010)', async () => {
    const engineModel: HubModel = {
      id: 'llama3.1:8b',
      name: 'llama3.1:8b',
      source: 'ollama',
      version: '8b',
      path: 'llama3.1:8b',
      installedAt: new Date().toISOString(),
      loaded: true,
    };
    const hub = new ModelHub({ storage: new InMemoryBackend(), engine: new FakeEngine([engineModel]) });
    hub.register(model({ id: 'gemma:2b', sizeBytes: 100 }), '/models/gemma.gguf');
    const overview = await hub.overview();
    expect(overview.installed).toHaveLength(1);
    expect(overview.installed[0]?.id).toBe('gemma:2b');
    expect(overview.engineModels).toHaveLength(1);
    expect(overview.engineModels[0]?.loaded).toBe(true);
    expect(overview.resources.memory).toBeDefined();
    expect(overview.endpoint).toBe('http://127.0.0.1:9999/v1');
  });

  it('overview() tolerates a down engine', async () => {
    const broken: ModelEngine = {
      id: 'broken',
      list: async () => {
        throw new Error('engine down');
      },
      load: async () => {},
      unload: async () => {},
      status: async () => [],
    };
    const hub = new ModelHub({ storage: new InMemoryBackend(), engine: broken });
    const overview = await hub.overview();
    expect(overview.engineModels).toEqual([]);
    expect(overview.endpoint).toBeUndefined();
  });
});
