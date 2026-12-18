/**
 * UAS — Local Model Hub shared types (IN-010, LMH-*).
 *
 * The Model Hub is a *management* layer over existing inference engines
 * (Ollama, llama.cpp, vLLM, LM Studio, …) — it is not a proprietary inference
 * engine. These types are engine-agnostic: a `ModelEngine` adapts a concrete
 * engine to this contract so the hub stays engine-neutral.
 */
import type { UasId } from '../providers/interface.js';

/** A model file format the hub tracks (LMH-004). */
export type ModelFormat = 'gguf' | 'safetensors' | 'other';

/**
 * A quantization variant of a model (LMH-004). `bits` is the effective bits
 * per weight, used for size/fit estimation; `label` is the human tag (e.g.
 * `Q4_K_M`, `F16`).
 */
export interface Quantization {
  readonly label: string;
  readonly bits: number;
}

/**
 * A model as described by a catalog source (LMH-001). Fields are best-effort:
 * a source that does not report a size/params/quant leaves them undefined —
 * the hub never invents them.
 */
export interface CatalogModel {
  /** Source-scoped id (e.g. `llama3.1:8b`, `unsloth/...gguf`). */
  readonly id: UasId;
  readonly name: string;
  /** The catalog source this entry came from (e.g. `ollama`, `huggingface`). */
  readonly source: UasId;
  /** Download URL, when the source exposes one. */
  readonly url?: string;
  /** File size in bytes, when known. */
  readonly sizeBytes?: number;
  /** Approximate parameter count (e.g. 8_000_000_000), when known. */
  readonly parameterCount?: number;
  readonly format?: ModelFormat;
  readonly quantization?: Quantization;
  /** Free-form tags from the source (e.g. `llama`, `vision`). */
  readonly tags?: readonly string[];
  /** Max context tokens, when known. */
  readonly maxContextTokens?: number;
}

/** Where a model's weights live once loaded (LMH-005). */
export type Placement = 'gpu' | 'cpu' | 'offload';

/**
 * The result of estimating whether a model fits on the current hardware
 * (LMH-005). `fits` is true when the estimate fits in the dominant device
 * (VRAM when a GPU is present, otherwise RAM).
 */
export interface FitEstimate {
  readonly fits: boolean;
  /** Estimated resident memory in bytes. */
  readonly estimatedBytes: number;
  readonly placement: Placement;
  /** Human-readable reasons (empty when it fits). */
  readonly reasons: readonly string[];
}

/** Inference parameters for a loaded model (LMH-006). */
export interface InferenceConfig {
  readonly temperature?: number;
  readonly maxTokens?: number;
  /** Context window for the load, when the engine supports it. */
  readonly contextLength?: number;
}

/** The state of one installed model in the hub (LMH-003). */
export interface HubModel {
  /** UAS id (source-scoped, e.g. `llama3.1:8b`). */
  readonly id: UasId;
  readonly name: string;
  readonly source: UasId;
  /** The version/tag of this install (LMH-003). */
  readonly version: string;
  /** Absolute path to the model file. */
  readonly path: string;
  readonly sizeBytes?: number;
  readonly parameterCount?: number;
  readonly format?: ModelFormat;
  readonly quantization?: Quantization;
  /** SHA-256 hex of the file (set after a verified download). */
  readonly sha256?: string;
  readonly installedAt: string;
  /** True while the engine reports the model resident. */
  readonly loaded: boolean;
  readonly inference?: InferenceConfig;
}

/** A progress event emitted while a model downloads (LMH-002). */
export interface DownloadProgress {
  readonly received: number;
  readonly total?: number;
  /** True when this is the final (completed) event. */
  readonly done: boolean;
}

/** The result of a completed, verified download (LMH-002). */
export interface DownloadResult {
  readonly path: string;
  readonly sizeBytes: number;
  readonly sha256: string;
}

/**
 * An inference engine the hub can manage (LMH-006). Implementations adapt a
 * concrete engine (Ollama, llama.cpp, …) to this contract.
 */
export interface ModelEngine {
  readonly id: UasId;
  /** Models the engine currently has available (installed + loaded state). */
  list(): Promise<readonly HubModel[]>;
  /** Load a model (no-op when already loaded). */
  load(id: UasId, config?: InferenceConfig): Promise<void>;
  /** Unload a model (no-op when not loaded). */
  unload(id: UasId): Promise<void>;
  /** Download a model into the engine, when supported (Ollama `/api/pull`). */
  pull?(
    id: UasId,
    options?: { onProgress?: (progress: DownloadProgress) => void; signal?: AbortSignal }
  ): Promise<void>;
  /** Live loaded-model state from the engine (e.g. Ollama `/api/ps`). */
  status(): Promise<readonly HubModel[]>;
  /**
   * The OpenAI-compatible base URL this engine serves local models on
   * (LMH-009), when it exposes one. `undefined` when it does not.
   */
  endpointUrl?(): string | undefined;
}
