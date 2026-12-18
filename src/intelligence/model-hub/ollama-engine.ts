/**
 * UAS — Ollama engine adapter (LMH-006).
 *
 * Adapts a local Ollama server to the `ModelEngine` contract so the Model Hub
 * can load/unload models and read live loaded state. Uses Ollama's HTTP API:
 * - `GET /api/tags`  → installed models
 * - `GET /api/ps`    → loaded (resident) models
 * - `POST /api/generate` with no prompt → load a model (`keep_alive: -1`: stay
 *   loaded until unloaded) or unload it (`keep_alive: 0`)
 *
 * Local-first: no API key, injectable `fetch` for offline tests.
 */
import type { UasId } from '../providers/interface.js';
import { defaultFetch, readJson, type FetchFn } from '../providers/http.js';
import type { DownloadProgress, HubModel, InferenceConfig, ModelEngine } from './types.js';

export const OLLAMA_DEFAULT_BASE_URL = 'http://127.0.0.1:11434';

export interface OllamaEngineOptions {
  /** Ollama server base URL. Defaults to `http://127.0.0.1:11434`. */
  readonly baseUrl?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  readonly fetch?: FetchFn;
}

interface OllamaTag {
  name: string;
  size?: number;
  details?: { family?: string; parameter_size?: string };
}

interface OllamaPsModel {
  name: string;
  size_vram?: number;
  size?: number;
  details?: { family?: string; parameter_size?: string };
}

interface OllamaPsResponse {
  models: OllamaPsModel[];
}

interface OllamaTagsResponse {
  models: OllamaTag[];
}

/**
 * The Ollama `ModelEngine` (LMH-006).
 */
export class OllamaEngine implements ModelEngine {
  readonly id: UasId = 'ollama';
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;

  constructor(options: OllamaEngineOptions = {}) {
    this.baseUrl = (options.baseUrl ?? OLLAMA_DEFAULT_BASE_URL).replace(/\/$/, '');
    this.fetch = options.fetch ?? defaultFetch;
  }

  /** Installed models, with loaded state from `/api/ps`. */
  async list(): Promise<readonly HubModel[]> {
    const [tags, ps] = await Promise.all([
      this.fetchJson<OllamaTagsResponse>(`${this.baseUrl}/api/tags`),
      this.fetchJson<OllamaPsResponse>(`${this.baseUrl}/api/ps`).catch(() => ({ models: [] })),
    ]);
    const loadedNames = new Set(ps.models.map((m) => m.name));
    return (tags.models ?? []).map((tag) => this.toHubModel(tag, loadedNames.has(tag.name)));
  }

  /** Load a model (no-op when already loaded). */
  async load(id: UasId, config?: InferenceConfig): Promise<void> {
    const body: Record<string, unknown> = { model: id, keep_alive: -1, stream: false };
    if (config?.contextLength !== undefined) body.options = { num_ctx: config.contextLength };
    await this.post(`${this.baseUrl}/api/generate`, body);
  }

  /** Unload a model (no-op when not loaded). */
  async unload(id: UasId): Promise<void> {
    await this.post(`${this.baseUrl}/api/generate`, { model: id, keep_alive: 0, stream: false });
  }

  /** Download a model with Ollama's NDJSON progress stream. */
  async pull(
    id: UasId,
    options: { onProgress?: (progress: DownloadProgress) => void; signal?: AbortSignal } = {}
  ): Promise<void> {
    const res = await this.fetch(`${this.baseUrl}/api/pull`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ model: id, stream: true }),
      ...(options.signal !== undefined ? { signal: options.signal } : {}),
    });
    if (!res.ok) throw new Error(`Ollama pull ${id} → HTTP ${res.status}`);
    if (res.body === null) throw new Error('Ollama pull returned no progress stream');
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    let succeeded = false;
    let received = 0;
    const consume = (line: string): void => {
      if (line.trim() === '') return;
      const event = JSON.parse(line) as { status?: string; error?: string; completed?: number; total?: number };
      if (typeof event.error === 'string') throw new Error(event.error);
      if (event.completed !== undefined) received = event.completed;
      options.onProgress?.({
        received,
        ...(event.total !== undefined ? { total: event.total } : {}),
        done: event.status === 'success',
      });
      if (event.status === 'success') succeeded = true;
    };
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const lines = buffer.split('\n');
      buffer = lines.pop() ?? '';
      for (const line of lines) consume(line);
    }
    buffer += decoder.decode();
    if (buffer !== '') consume(buffer);
    if (!succeeded) throw new Error(`Ollama pull ${id} ended before success`);
  }

  /** Live loaded-model state from the engine. */
  async status(): Promise<readonly HubModel[]> {
    const ps = await this.fetchJson<OllamaPsResponse>(`${this.baseUrl}/api/ps`);
    return (ps.models ?? []).map((m) =>
      this.toHubModel({ name: m.name, ...(m.size !== undefined ? { size: m.size } : {}) }, true)
    );
  }

  /** Ollama serves local models over its OpenAI-compatible `/v1` endpoint. */
  endpointUrl(): string | undefined {
    return `${this.baseUrl}/v1`;
  }

  private toHubModel(tag: { name: string; size?: number }, loaded: boolean): HubModel {
    const version = tag.name.includes(':') ? tag.name.slice(tag.name.lastIndexOf(':') + 1) : 'latest';
    return {
      id: tag.name,
      name: tag.name,
      source: 'ollama',
      version,
      path: tag.name,
      ...(tag.size !== undefined ? { sizeBytes: tag.size } : {}),
      installedAt: new Date().toISOString(),
      loaded,
    };
  }

  private async fetchJson<T>(url: string): Promise<T> {
    const res = await this.fetch(url);
    if (!res.ok) throw new Error(`Ollama ${url} → HTTP ${res.status}`);
    return readJson<T>(res);
  }

  private async post(url: string, body: Record<string, unknown>): Promise<void> {
    const res = await this.fetch(url, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`Ollama ${url} → HTTP ${res.status}`);
    await res.body?.cancel().catch(() => {});
  }
}
