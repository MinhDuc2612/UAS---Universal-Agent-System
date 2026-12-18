/**
 * UAS — Local Model Hub (IN-010).
 *
 * A *management* layer over existing inference engines (Ollama, llama.cpp,
 * vLLM, LM Studio, …). It is not a proprietary inference engine. The hub:
 * - discovers + searches models across catalog sources (LMH-001)
 * - downloads models, resumably, with integrity verification (LMH-002)
 * - stores + versions models locally (LMH-003)
 * - tracks format + quantization variants (LMH-004)
 * - detects hardware + estimates fit before load (LMH-005)
 * - loads/unloads models + per-model inference config (LMH-006)
 * - serves local models via the engine's OpenAI-compatible endpoint (LMH-009)
 * - monitors live resource usage (LMH-010)
 *
 * Local-first: every capability works offline against a local engine; the
 * network is only used when a catalog source or download asks for it.
 */
import type { UasId } from '../providers/interface.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import {
  ResourceMonitor,
  type GpuSampler,
  type ResourceSnapshot,
} from '../../infrastructure/resource-cost/resource-monitor.js';
import { Catalog, type CatalogSource } from './catalog.js';
import { ModelStore } from './store.js';
import { detectHardware, estimateFit, type FitOptions, type HardwareInfo } from './hardware.js';
import { downloadModel, type DownloadOptions } from './downloader.js';
import type {
  CatalogModel,
  DownloadProgress,
  DownloadResult,
  FitEstimate,
  HubModel,
  InferenceConfig,
  ModelEngine,
} from './types.js';

export interface ModelHubOptions {
  /** The storage backend for the model registry (LMH-003). */
  readonly storage: StorageBackend;
  /** The inference engine to manage (LMH-006). Defaults to none. */
  readonly engine?: ModelEngine;
  /** A GPU sampler for hardware detection (LMH-005). Omit → RAM-only estimate. */
  readonly gpu?: GpuSampler;
  /** Catalog sources to search (LMH-001). */
  readonly sources?: readonly CatalogSource[];
}

export interface DownloadModelOptions {
  /** A catalog entry to download (provides url + metadata). */
  readonly model: CatalogModel;
  /** Where to write the model file. */
  readonly destPath: string;
  /** Expected SHA-256 hex (LMH-002 integrity). */
  readonly expectedSha256?: string;
  /** Injectable fetch. */
  readonly fetch?: DownloadOptions['fetch'];
  /** Cancellation signal. */
  readonly signal?: AbortSignal;
  /** Progress callback. */
  readonly onProgress?: (progress: DownloadProgress) => void;
  /** Register the model in the store after a successful download. */
  readonly register?: boolean;
}

/**
 * The Local Model Hub (IN-010).
 */
export class ModelHub {
  private readonly store: ModelStore;
  private readonly catalog: Catalog;
  private readonly monitor: ResourceMonitor;
  private readonly engine: ModelEngine | undefined;
  private readonly gpu: GpuSampler | undefined;

  constructor(options: ModelHubOptions) {
    this.store = new ModelStore(options.storage);
    this.catalog = new Catalog();
    for (const source of options.sources ?? []) this.catalog.addSource(source);
    this.engine = options.engine;
    this.gpu = options.gpu;
    this.monitor = new ResourceMonitor({ ...(options.gpu !== undefined ? { gpu: options.gpu } : {}) });
  }

  // ── LMH-001: discovery + search ──────────────────────────────────────────
  addSource(source: CatalogSource): this {
    this.catalog.addSource(source);
    return this;
  }

  /** Search models across catalog sources (LMH-001). */
  search(query?: Parameters<Catalog['search']>[0], sources?: readonly UasId[]): Promise<readonly CatalogModel[]> {
    return this.catalog.search(query, sources);
  }

  // ── LMH-002: download (resumable + integrity) ────────────────────────────
  /** Download a model, resumably, with integrity verification (LMH-002). */
  async download(options: DownloadModelOptions): Promise<DownloadResult & { registered?: HubModel }> {
    const result = await downloadModel({
      url: options.model.url ?? '',
      destPath: options.destPath,
      ...(options.expectedSha256 !== undefined ? { expectedSha256: options.expectedSha256 } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
      ...(options.onProgress !== undefined ? { onProgress: options.onProgress } : {}),
    });
    if (options.register) {
      const registered = this.store.register(options.model, options.destPath);
      return { ...result, registered };
    }
    return result;
  }

  // ── LMH-003/004: storage + versioning + format/quantization ──────────────
  /** All installed models (LMH-003). */
  listInstalled(): readonly HubModel[] {
    return this.store.list();
  }

  /** The versions installed for a (source, id) (LMH-003). */
  versions(source: UasId, id: UasId): readonly string[] {
    return this.store.versions(source, id);
  }

  /** Record a model as installed (LMH-003, LMH-004). */
  register(model: CatalogModel, path: string, options?: Parameters<ModelStore['register']>[2]): HubModel {
    return this.store.register(model, path, options);
  }

  /** Remove an installed model's record (LMH-003). */
  remove(source: UasId, id: UasId, version: string): boolean {
    return this.store.remove(source, id, version);
  }

  // ── LMH-005: hardware detection + fit estimation ─────────────────────────
  /** Detect the machine's CPU / RAM / GPU (LMH-005). */
  hardware(): HardwareInfo {
    return detectHardware(this.gpu);
  }

  /** Estimate whether a model fits on the current hardware (LMH-005). */
  estimateFit(model: CatalogModel, options?: FitOptions): FitEstimate {
    return estimateFit(model, this.hardware(), options);
  }

  // ── LMH-006: load/unload + inference config ──────────────────────────────
  /** The managed engine, if any. */
  get engineId(): UasId | undefined {
    return this.engine?.id;
  }

  /** Models the engine has available (installed + loaded state). */
  async engineModels(): Promise<readonly HubModel[]> {
    if (this.engine === undefined) return [];
    return this.engine.list();
  }

  /** Load a model on the engine (LMH-006). */
  async load(id: UasId, config?: InferenceConfig): Promise<void> {
    if (this.engine === undefined) throw new Error('No engine configured for the model hub');
    await this.engine.load(id, config);
  }

  /** Unload a model from the engine (LMH-006). */
  async unload(id: UasId): Promise<void> {
    if (this.engine === undefined) throw new Error('No engine configured for the model hub');
    await this.engine.unload(id);
  }

  /** Download into an engine that supports pulls (Ollama). */
  async pull(
    id: UasId,
    options: { onProgress?: (progress: DownloadProgress) => void; signal?: AbortSignal } = {}
  ): Promise<void> {
    if (this.engine?.pull === undefined) throw new Error('This engine does not support model downloads');
    await this.engine.pull(id, options);
  }

  // ── LMH-009: serve local models (OpenAI-compatible endpoint) ─────────────
  /**
   * The base URL that serves local models over an OpenAI-compatible endpoint
   * (LMH-009). For Ollama this is the server's `/v1` endpoint. `undefined`
   * when no engine is configured.
   */
  endpoint(): string | undefined {
    return this.engine?.endpointUrl?.();
  }

  // ── LMH-010: live resource monitoring ────────────────────────────────────
  /** A live resource snapshot (LMH-010). */
  resources(): ResourceSnapshot {
    return this.monitor.sample();
  }

  /**
   * A combined view of installed models + live resource usage (LMH-003 +
   * LMH-010), for the dashboard.
   */
  async overview(): Promise<{
    readonly installed: readonly HubModel[];
    readonly engineModels: readonly HubModel[];
    readonly resources: ResourceSnapshot;
    readonly endpoint?: string;
  }> {
    const engineModels = this.engine === undefined ? [] : await this.engine.list().catch(() => [] as HubModel[]);
    const endpoint = this.endpoint();
    return {
      installed: this.store.list(),
      engineModels,
      resources: this.monitor.sample(),
      ...(endpoint !== undefined ? { endpoint } : {}),
    };
  }
}
