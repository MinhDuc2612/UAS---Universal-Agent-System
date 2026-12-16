/**
 * UAS — Custom endpoint adapter (IN-006).
 *
 * A first-class, user-configured provider that speaks the OpenAI Chat
 * Completions wire format against any endpoint the user points at. It reuses
 * {@link OpenAIAdapter} for chat/stream (which already supports a custom
 * `baseUrl`, auth, and model mapping) so a self-hosted or third-party
 * OpenAI-compatible server can be registered as its own provider in the
 * router and configured via `config.providers.<id>`.
 *
 * - Model discovery hits the endpoint's `/v1/models` (OpenAI-compatible) and
 *   caches the result so it works offline (local-first guarantee).
 * - `modelMap` remaps a UAS model id to the endpoint's model id before sending.
 *
 * Acceptance (IN-006): a user-configured endpoint works with auth + model
 * mapping. No new wire protocol — the OpenAI-compatible contract is reused.
 */
import type { ChatRequest, ChatResponse, ModelInfo, ProviderAdapter, StreamEvent, UasId } from './interface.js';
import { apiRoot, OpenAIAdapter, type OpenAIOptions } from './openai.js';
import { detectProfile } from './capabilities.js';
import { defaultFetch, type FetchFn } from './http.js';
import type { ProviderAuth } from './auth.js';

export interface CustomEndpointOptions {
  /** Provider id for the router. Defaults to `custom`. */
  providerId?: UasId;
  /** Display name. Defaults to `Custom endpoint`. */
  name?: string;
  /** API key for the endpoint (sent as `Authorization: Bearer`). */
  apiKey?: string;
  /** Pluggable auth (IN-014). Overrides `apiKey` when both are given. */
  auth?: ProviderAuth;
  /** Endpoint base URL (OpenAI-compatible). */
  baseUrl?: string;
  /** Map a UAS model id to the endpoint's model id before sending. */
  modelMap?: Partial<Record<UasId, UasId>>;
  /**
   * Only these models. The endpoint's own `/v1/models` list is ignored, and a
   * call for any other model is refused — a curated list (like opencode's free
   * models), not the whole catalog of the endpoint.
   */
  models?: readonly UasId[];
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. */
  timeoutMs?: number;
}

interface OpenAIModelsResponse {
  data: Array<{ id: string }>;
}

export class CustomEndpointAdapter implements ProviderAdapter {
  readonly id: UasId;
  readonly name: string;
  private readonly inner: OpenAIAdapter;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  /** The fixed model list, when the provider offers only these. */
  private readonly allow: readonly UasId[] | undefined;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = [];

  constructor(options: CustomEndpointOptions = {}) {
    this.id = options.providerId ?? 'custom';
    this.name = options.name ?? 'Custom endpoint';
    this.baseUrl = apiRoot(options.baseUrl ?? '');
    this.fetch = options.fetch ?? defaultFetch;
    this.allow = options.models;
    const innerOptions: OpenAIOptions = {
      ...(options.auth !== undefined ? { auth: options.auth } : {}),
      ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
      ...(options.baseUrl !== undefined ? { baseUrl: options.baseUrl } : {}),
      ...(options.modelMap !== undefined ? { modelMap: options.modelMap } : {}),
      ...(options.fetch !== undefined ? { fetch: options.fetch } : {}),
      ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    };
    this.inner = new OpenAIAdapter(innerOptions);
  }

  /** Seed the offline model cache (e.g. from a prior discovery). */
  setModelCache(models: readonly ModelInfo[]): void {
    this.modelCache = models;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    if (this.allow !== undefined) return this.allow.map((id) => this.toModelInfo(id));
    if (this.baseUrl.length === 0) return this.modelCache;
    try {
      const res = await this.fetch(`${this.baseUrl}/v1/models`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = (await res.json()) as OpenAIModelsResponse;
      const models = (data.data ?? []).map((m) => this.toModelInfo(m.id));
      this.modelCache = models;
      return models;
    } catch {
      // Offline: fall back to the cache (local-first guarantee).
      return this.modelCache;
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    this.checkAllowed(request.model);
    return this.inner.chat(request);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    this.checkAllowed(request.model);
    yield* this.inner.chatStream(request);
  }

  /** A provider with a fixed list offers only those models. */
  private checkAllowed(model: UasId): void {
    if (this.allow !== undefined && !this.allow.includes(model)) {
      throw new Error(`Provider "${this.id}" offers only: ${this.allow.join(', ')}`);
    }
  }

  private toModelInfo(id: string): ModelInfo {
    const profile = detectProfile(this.id, id);
    return {
      id,
      name: id,
      capabilities: profile.capabilities,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
    };
  }
}
