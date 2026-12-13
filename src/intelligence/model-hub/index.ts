/**
 * UAS — Local Model Hub barrel (IN-010, LMH-*).
 *
 * Public entry point for the Model Hub: the `ModelHub` management layer, the
 * `Catalog` (discovery + search), the `ModelStore` (storage + versioning),
 * the resumable + integrity-verified `downloadModel`, hardware detection +
 * fit estimation, and the Ollama engine adapter.
 */
export { ModelHub, type ModelHubOptions, type DownloadModelOptions } from './model-hub.js';
export { Catalog, type CatalogSource, type SearchQuery } from './catalog.js';
export { ModelStore, type RegisterOptions } from './store.js';
export { downloadModel, sha256File, partPath, IntegrityError, type DownloadOptions } from './downloader.js';
export {
  detectHardware,
  estimateFit,
  formatBytes,
  DEFAULT_FIT_OVERHEAD,
  type HardwareInfo,
  type GpuSampler,
  type FitOptions,
} from './hardware.js';
export { OllamaEngine, OLLAMA_DEFAULT_BASE_URL, type OllamaEngineOptions } from './ollama-engine.js';
export {
  benchmark,
  parseBenchCases,
  DEFAULT_BENCH_CASES,
  type BenchCase,
  type BenchResult,
  type BenchOptions,
} from './benchmark.js';
export { VllmLora, type LoraAdapter, type VllmLoraOptions } from './lora.js';
export type {
  CatalogModel,
  DownloadProgress,
  DownloadResult,
  FitEstimate,
  HubModel,
  InferenceConfig,
  ModelEngine,
  ModelFormat,
  Placement,
  Quantization,
} from './types.js';
