/**
 * UAS — Ollama provider adapter (IN-005).
 *
 * Implements `ProviderAdapter` over the Ollama HTTP API (`/api/chat`,
 * `/api/tags`). Local-first: works offline against a local Ollama server,
 * and model discovery hits `/api/tags` (cached for offline use).
 *
 * - No API key required (local server); defaults to `NoAuth`, but accepts a
 *   `ProviderAuth` (IN-014) for completeness (e.g. a remote Ollama behind a
 *   proxy that wants a header).
 * - An injectable `fetch` keeps the test suite fully offline.
 * - Capabilities are declared per model (IN-008), never assumed.
 */
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  ProviderAdapter,
  StreamEvent,
  ToolDefinition,
  UasId,
} from './interface.js';
import {
  defaultFetch,
  ndjson,
  readJson,
  requireInlineImage,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  callSignal,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import { detectProfile } from './capabilities.js';
import { NoAuth, type ProviderAuth } from './auth.js';

export const DEFAULT_BASE_URL = 'http://127.0.0.1:11434';

export interface OllamaOptions {
  /**
   * Pluggable auth (IN-014). Defaults to `NoAuth` (local server). Accepts a
   * custom auth for completeness (e.g. a proxied remote Ollama).
   */
  auth?: ProviderAuth;
  /** Ollama server base URL. Defaults to `http://127.0.0.1:11434`. */
  baseUrl?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

interface OllamaTag {
  name: string;
  size?: number;
  details?: { family?: string; parameter_size?: string };
}

interface OllamaTagsResponse {
  models: OllamaTag[];
}

interface OllamaMessage {
  role: string;
  content: string;
  tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  /** Base64 images (no data: prefix), for vision models. */
  images?: string[];
}

interface OllamaChatRequest {
  model: string;
  messages: OllamaMessage[];
  stream: boolean;
  options?: Record<string, unknown>;
  tools?: ToolDefinition[];
}

interface OllamaChatResponse {
  model: string;
  message: OllamaMessage;
  done: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

interface OllamaStreamChunk {
  model: string;
  message: {
    role: string;
    content: string;
    tool_calls?: { function: { name: string; arguments: Record<string, unknown> } }[];
  };
  done: boolean;
  prompt_eval_count?: number;
  eval_count?: number;
}

export class OllamaAdapter implements ProviderAdapter {
  readonly id = 'ollama';
  readonly name = 'Ollama';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = [];

  constructor(options: OllamaOptions = {}) {
    this.auth = options.auth ?? new NoAuth();
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/$/, '');
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  /** Seed the offline model cache (e.g. from a prior discovery). */
  setModelCache(models: readonly ModelInfo[]): void {
    this.modelCache = models;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const res = await this.fetch(`${this.baseUrl}/api/tags`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<OllamaTagsResponse>(res);
      const models = data.models.map((m) => this.toModelInfo(m.name));
      this.modelCache = models;
      return models;
    } catch {
      // Offline: fall back to the cache (local-first guarantee).
      return this.modelCache;
    }
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = this.buildBody(request, false);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<OllamaChatResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const body = this.buildBody(request, true);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/api/chat`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    }
    if (!res.ok) {
      yield { type: 'error', error: await toProviderError(res) };
      return;
    }
    if (res.body === null) {
      yield { type: 'error', error: { code: 'unknown', message: 'Empty stream body', retryable: false } };
      return;
    }

    let text = '';
    let stopReason: ChatResponse['stopReason'] = 'end';
    const toolCalls: ContentBlock[] = [];
    const usage = { inputTokens: 0, outputTokens: 0 };

    for await (const chunk of ndjson<OllamaStreamChunk>(res.body)) {
      if (chunk.message?.content) {
        text += chunk.message.content;
        yield { type: 'textDelta', text: chunk.message.content };
      }
      for (const tc of chunk.message?.tool_calls ?? []) {
        const input = tc.function?.arguments ?? {};
        const id = `ollama_${toolCalls.length}`;
        toolCalls.push({ type: 'toolCall', id, name: tc.function?.name ?? '', input });
        yield { type: 'toolCallStart', id, name: tc.function?.name ?? '' };
      }
      if (chunk.prompt_eval_count !== undefined) usage.inputTokens = chunk.prompt_eval_count;
      if (chunk.eval_count !== undefined) usage.outputTokens = chunk.eval_count;
      if (chunk.done) stopReason = toolCalls.length > 0 ? 'toolCall' : 'end';
    }

    const content: ContentBlock[] = [];
    if (text.length > 0) content.push({ type: 'text', text });
    content.push(...toolCalls);
    yield { type: 'done', response: { model: request.model, content, stopReason, usage, raw: { id: 'stream' } } };
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...this.auth.headers() };
  }

  private buildBody(request: ChatRequest, stream: boolean): OllamaChatRequest {
    const body: OllamaChatRequest = {
      model: request.model,
      messages: request.messages.map((m) => this.toOllamaMessage(m)),
      stream,
    };
    const options: Record<string, unknown> = {};
    if (request.temperature !== undefined) options.temperature = request.temperature;
    if (request.maxTokens !== undefined) options.num_predict = request.maxTokens;
    if (Object.keys(options).length > 0) body.options = options;
    if (request.tools && request.tools.length > 0) body.tools = [...request.tools];
    return body;
  }

  private toOllamaMessage(message: ChatMessage): OllamaMessage {
    if (message.role === 'assistant') {
      const toolCalls = message.content
        .filter((b): b is Extract<ContentBlock, { type: 'toolCall' }> => b.type === 'toolCall')
        .map((b) => ({ function: { name: b.name, arguments: b.input } }));
      const out: OllamaMessage = {
        role: 'assistant',
        content: message.content
          .filter((b) => b.type === 'text')
          .map((b) => (b.type === 'text' ? b.text : ''))
          .join(''),
      };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      return out;
    }
    if (message.role === 'tool') {
      const first = message.content[0];
      return { role: 'tool', content: first?.type === 'toolResult' ? first.content : '' };
    }
    // system / user: the text, plus images for vision models (IN-013).
    const out: OllamaMessage = {
      role: message.role,
      content: message.content.map((b) => (b.type === 'text' ? b.text : '')).join(''),
    };
    const images = message.content.flatMap((b) =>
      b.type === 'image' ? [requireInlineImage(b.url, 'Ollama').data] : []
    );
    if (images.length > 0) out.images = images;
    return out;
  }

  private toResponse(model: UasId, data: OllamaChatResponse): ChatResponse {
    const content: ContentBlock[] = [];
    if (data.message.content) content.push({ type: 'text', text: data.message.content });
    for (const tc of data.message.tool_calls ?? []) {
      content.push({
        type: 'toolCall',
        id: `ollama_${content.length}`,
        name: tc.function?.name ?? '',
        input: tc.function?.arguments ?? {},
      });
    }
    return {
      model,
      content,
      stopReason: (data.message.tool_calls?.length ?? 0) > 0 ? 'toolCall' : 'end',
      usage: { inputTokens: data.prompt_eval_count ?? 0, outputTokens: data.eval_count ?? 0 },
      raw: data,
    };
  }

  private toModelInfo(name: string): ModelInfo {
    const profile = detectProfile(this.id, name);
    return {
      id: name,
      name,
      capabilities: profile.capabilities,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
    };
  }
}
