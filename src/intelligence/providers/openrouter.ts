/**
 * UAS — OpenRouter provider (the `key-sign-in` way). OpenAI format at https://openrouter.ai/api.
 *
 * Models are named `openrouter/<model>`. The key is looked up when each call starts (shell/.env
 * first, then the keychain: spec D2). Prices come from OpenRouter's public model list, so cost
 * counting and spend limits work as for other keys.
 */
import { inspect } from 'node:util';
import type { AuthKind, ProviderAuth } from './auth.js';
import { detectProfile } from './capabilities.js';
import { defaultFetch, readJson, type FetchFn } from './http.js';
import type {
  ChatRequest,
  ChatResponse,
  ModelInfo,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
  UasId,
} from './interface.js';
import { apiRoot, OpenAIAdapter } from './openai.js';
import { bareModel, withPrefix } from './prefix.js';

export const OPENROUTER_URL = 'https://openrouter.ai/api';
const NO_KEY = 'No OpenRouter key. Sign in (uas auth login openrouter) or set OPENROUTER_API_KEY.';

/** Bearer auth whose key is set before each call. Never serialized. */
class LoadedKeyAuth implements ProviderAuth {
  readonly kind: AuthKind = 'apiKey';
  key: string | undefined;

  headers(): Record<string, string> {
    if (this.key === undefined) throw new Error(NO_KEY);
    return { authorization: `Bearer ${this.key}` };
  }
  toJSON(): Record<string, string> {
    return { kind: this.kind, provider: 'openrouter' };
  }
  [inspect.custom](): string {
    return 'LoadedKeyAuth(openrouter)';
  }
}

interface Price {
  readonly inputPerMTokens: number;
  readonly outputPerMTokens: number;
}

interface OpenRouterModels {
  data?: Array<{
    id: string;
    name?: string;
    context_length?: number;
    pricing?: { prompt?: string; completion?: string };
  }>;
}

export interface OpenRouterOptions {
  /** The key, looked up when a call starts. */
  readonly key: () => Promise<string | undefined>;
  readonly baseUrl?: string;
  readonly fetch?: FetchFn;
}

export class OpenRouterAdapter implements ProviderAdapter {
  readonly id = 'openrouter';
  readonly name = 'OpenRouter';
  private readonly auth = new LoadedKeyAuth();
  private readonly key: () => Promise<string | undefined>;
  private readonly inner: OpenAIAdapter;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private models: readonly ModelInfo[] = [];
  private readonly prices = new Map<UasId, Price>();
  private loaded: Promise<void> | undefined;

  constructor(options: OpenRouterOptions) {
    this.key = options.key;
    this.baseUrl = apiRoot(options.baseUrl ?? OPENROUTER_URL);
    this.fetch = options.fetch ?? defaultFetch;
    this.inner = new OpenAIAdapter({ auth: this.auth, baseUrl: this.baseUrl, fetch: this.fetch, streamUsage: true });
  }

  /** The model list is public and carries the prices. */
  async listModels(): Promise<readonly ModelInfo[]> {
    await this.loadModels();
    return withPrefix(this.id, this.models);
  }

  /** Price per million tokens, once the model list is loaded. */
  price(model: UasId): Price | undefined {
    return this.prices.get(bareModel(this.id, model));
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    await this.before();
    return this.inner.chat({ ...request, model: bareModel(this.id, request.model) });
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    await this.before();
    yield* this.inner.chatStream({ ...request, model: bareModel(this.id, request.model) });
  }

  private async before(): Promise<void> {
    this.auth.key = await this.key();
    if (this.auth.key === undefined) throw { code: 'auth', message: NO_KEY, retryable: false } satisfies ProviderError;
    await this.loadModels(); // prices for cost counting
  }

  private loadModels(): Promise<void> {
    return (this.loaded ??= (async () => {
      const res = await this.fetch(`${this.baseUrl}/v1/models`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<OpenRouterModels>(res);
      this.models = (data.data ?? []).map((m) => ({
        id: m.id,
        name: m.name ?? m.id,
        capabilities: detectProfile(this.id, m.id).capabilities,
        ...(m.context_length !== undefined ? { maxContextTokens: m.context_length } : {}),
      }));
      for (const m of data.data ?? []) {
        const input = m.pricing?.prompt === '' ? NaN : Number(m.pricing?.prompt);
        const output = m.pricing?.completion === '' ? NaN : Number(m.pricing?.completion);
        // A negative, empty or missing price means "no fixed price" (openrouter/auto): not guessed.
        if (Number.isFinite(input) && Number.isFinite(output) && input >= 0 && output >= 0)
          this.prices.set(m.id, { inputPerMTokens: input * 1e6, outputPerMTokens: output * 1e6 });
      }
    })().catch(() => {
      this.loaded = undefined; // offline: try again on the next call
    }));
  }
}
