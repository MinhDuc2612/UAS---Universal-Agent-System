/**
 * UAS — OpenAI + OpenAI-compatible provider adapter (IN-003).
 *
 * Implements `ProviderAdapter` over the OpenAI Chat Completions API
 * (`/v1/chat/completions`). Works against OpenAI and any OpenAI-compatible
 * endpoint (custom `baseUrl`), with optional auth and model mapping.
 *
 * - Credentials come from a pluggable `ProviderAuth` (IN-014) or, for
 *   back-compat, a direct `apiKey`. The key (when present) is sent only in
 *   the `Authorization` header.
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
  readJson,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  callSignal,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import { detectProfile, knownModels } from './capabilities.js';
import { ApiKeyAuth, NoAuth, type ProviderAuth } from './auth.js';

export const DEFAULT_BASE_URL = 'https://api.openai.com';

export interface OpenAIOptions {
  /**
   * Pluggable auth (IN-014). When provided, its headers are used. Defaults
   * to a Bearer API-key auth built from `apiKey` (or `NoAuth` if absent).
   */
  auth?: ProviderAuth;
  /** API key (from config/secrets). Back-compat shorthand. Optional for local/self-hosted endpoints. */
  apiKey?: string;
  /** API base URL (OpenAI or any compatible endpoint). */
  baseUrl?: string;
  /** Map a UAS model id to a provider model id before sending. */
  modelMap?: Partial<Record<UasId, UasId>>;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
  /** Ask for token usage in streams (`stream_options.include_usage`) so cost counting works. */
  streamUsage?: boolean;
}

/** A known OpenAI model id (offline capability table). */
export const KNOWN_OPENAI_MODELS: readonly UasId[] = ['gpt-4o', 'gpt-4o-mini', 'gpt-3.5-turbo'];

interface OpenAIContentPart {
  type: string;
  text?: string;
  image_url?: { url: string };
}

interface OpenAIMessage {
  role: string;
  content: string | OpenAIContentPart[];
  tool_calls?: OpenAIToolCall[];
  tool_call_id?: string;
}

interface OpenAIToolCall {
  id: string;
  type: 'function';
  function: { name: string; arguments: string };
}

/** The server root: OpenAI-style URLs are often given with `/v1`, which the adapters add themselves. */
export function apiRoot(url: string): string {
  return url.replace(/\/+$/, '').replace(/\/v1$/, '');
}

interface OpenAIChatResponse {
  id: string;
  model: string;
  choices: Array<{
    message: OpenAIMessage;
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens: number; completion_tokens: number };
}

interface OpenAIStreamChunk {
  id: string;
  model: string;
  choices?: Array<{
    delta: {
      role?: string;
      content?: string;
      tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}

interface OpenAIModelsResponse {
  data: Array<{ id: string }>;
}

export class OpenAIAdapter implements ProviderAdapter {
  readonly id = 'openai';
  readonly name = 'OpenAI';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly modelMap: Partial<Record<UasId, UasId>>;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  private readonly streamUsage: boolean;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = knownModels('openai', KNOWN_OPENAI_MODELS);

  constructor(options: OpenAIOptions = {}) {
    this.auth = options.auth ?? (options.apiKey ? new ApiKeyAuth(options.apiKey) : new NoAuth());
    this.baseUrl = apiRoot(options.baseUrl ?? DEFAULT_BASE_URL);
    this.modelMap = options.modelMap ?? {};
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.streamUsage = options.streamUsage ?? false;
  }

  /** Seed the offline model cache (e.g. from a prior discovery). */
  setModelCache(models: readonly ModelInfo[]): void {
    this.modelCache = models;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const res = await this.fetch(`${this.baseUrl}/v1/models`, {
        headers: this.auth.headers(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<OpenAIModelsResponse>(res);
      const models = (data.data ?? []).map((m) => this.toModelInfo(m.id));
      this.modelCache = models;
      return models;
    } catch {
      // Offline: fall back to the cache (local-first guarantee).
      return this.modelCache;
    }
  }

  private toModelInfo(id: string): ModelInfo {
    const profile = detectProfile(this.id, id);
    return {
      id,
      name: id,
      capabilities: profile.capabilities,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
      ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = this.buildBody(request, false);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/chat/completions`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<OpenAIChatResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const body = this.buildBody(request, true);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/chat/completions`, {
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
    const toolCalls = new Map<number, { id: UasId; name: string; json: string }>();
    const usage = { inputTokens: 0, outputTokens: 0 };

    for await (const frame of sseFrames(res.body)) {
      if (frame.data === '[DONE]') break;
      let chunk: OpenAIStreamChunk;
      try {
        chunk = JSON.parse(frame.data) as OpenAIStreamChunk;
      } catch {
        continue;
      }
      if (chunk.usage) {
        usage.inputTokens = chunk.usage.prompt_tokens ?? 0;
        usage.outputTokens = chunk.usage.completion_tokens ?? 0;
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
      const delta = choice.delta;
      if (delta.content) {
        text += delta.content;
        yield { type: 'textDelta', text: delta.content };
      }
      for (const tc of delta.tool_calls ?? []) {
        const entry = toolCalls.get(tc.index) ?? { id: '', name: '', json: '' };
        if (tc.id) entry.id = tc.id;
        if (tc.function?.name) {
          if (entry.name === '') {
            entry.name = tc.function.name;
            yield { type: 'toolCallStart', id: entry.id, name: entry.name };
          }
        }
        if (tc.function?.arguments) {
          entry.json += tc.function.arguments;
          yield { type: 'toolCallDelta', id: entry.id, inputJsonDelta: tc.function.arguments };
        }
        toolCalls.set(tc.index, entry);
      }
      if (choice.finish_reason) stopReason = mapFinishReason(choice.finish_reason);
    }

    const content: ContentBlock[] = [];
    if (text.length > 0) content.push({ type: 'text', text });
    for (const tc of toolCalls.values()) {
      content.push({ type: 'toolCall', id: tc.id, name: tc.name, input: safeParse(tc.json) });
    }
    yield { type: 'done', response: { model: request.model, content, stopReason, usage, raw: { id: 'stream' } } };
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...this.auth.headers() };
  }

  private resolvedModel(model: UasId): UasId {
    return this.modelMap[model] ?? model;
  }

  private buildBody(request: ChatRequest, stream: boolean): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: this.resolvedModel(request.model),
      messages: request.messages.map((m) => this.toOpenAIMessage(m)),
      stream,
    };
    if (stream && this.streamUsage) body.stream_options = { include_usage: true };
    if (request.maxTokens !== undefined) body.max_tokens = request.maxTokens;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.stopSequences && request.stopSequences.length > 0) body.stop = request.stopSequences;
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(toOpenAITool);
    }
    return body;
  }

  private toOpenAIMessage(message: ChatMessage): OpenAIMessage {
    if (message.role === 'assistant') {
      const toolCalls: OpenAIToolCall[] = [];
      const parts: OpenAIContentPart[] = [];
      for (const b of message.content) {
        if (b.type === 'toolCall')
          toolCalls.push({
            id: b.id,
            type: 'function',
            function: { name: b.name, arguments: JSON.stringify(b.input) },
          });
        else if (b.type === 'text') parts.push({ type: 'text', text: b.text });
      }
      const out: OpenAIMessage = {
        role: 'assistant',
        content: parts.length > 0 ? parts.map((p) => p.text ?? '').join('') : '',
      };
      if (toolCalls.length > 0) out.tool_calls = toolCalls;
      return out;
    }
    if (message.role === 'tool') {
      const first = message.content[0];
      const content =
        first?.type === 'toolResult'
          ? first.content
          : message.content.map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join('');
      const out: OpenAIMessage = { role: 'tool', content };
      if (first?.type === 'toolResult') out.tool_call_id = first.toolCallId;
      return out;
    }
    // system / user
    const hasImage = message.content.some((b) => b.type === 'image');
    if (!hasImage) {
      return {
        role: message.role,
        content: message.content.map((b) => (b.type === 'text' ? b.text : JSON.stringify(b))).join(''),
      };
    }
    const parts: OpenAIContentPart[] = message.content.map((b) =>
      b.type === 'image'
        ? { type: 'image_url', image_url: { url: b.url } }
        : { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
    );
    return { role: message.role, content: parts };
  }

  private toResponse(model: UasId, data: OpenAIChatResponse): ChatResponse {
    // Some servers (LM Studio) answer a wrong path with HTTP 200 and `{ error }`.
    if (!Array.isArray(data.choices)) {
      const detail = (data as { error?: unknown }).error ?? data;
      throw toProviderErrorFromUnknown(
        new Error(`The model server sent no answer: ${typeof detail === 'string' ? detail : JSON.stringify(detail)}`)
      );
    }
    const choice = data.choices[0];
    const message = choice?.message;
    const content: ContentBlock[] = [];
    if (message) {
      if (typeof message.content === 'string' && message.content.length > 0) {
        content.push({ type: 'text', text: message.content });
      }
      for (const tc of message.tool_calls ?? []) {
        content.push({ type: 'toolCall', id: tc.id, name: tc.function.name, input: safeParse(tc.function.arguments) });
      }
    }
    return {
      model,
      content,
      stopReason: mapFinishReason(choice?.finish_reason ?? null),
      usage: { inputTokens: data.usage?.prompt_tokens ?? 0, outputTokens: data.usage?.completion_tokens ?? 0 },
      raw: data,
    };
  }
}

function toOpenAITool(tool: ToolDefinition): Record<string, unknown> {
  return {
    type: 'function',
    function: { name: tool.name, description: tool.description, parameters: tool.parameters },
  };
}

function mapFinishReason(reason: string | null): ChatResponse['stopReason'] {
  switch (reason) {
    case 'tool_calls':
      return 'toolCall';
    case 'length':
      return 'maxTokens';
    case 'content_filter':
      return 'refusal';
    case 'stop':
    case null:
      return 'end';
    default:
      return 'end';
  }
}

export function safeParse(json: string): Record<string, unknown> {
  if (json.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return { raw: json };
  }
}
