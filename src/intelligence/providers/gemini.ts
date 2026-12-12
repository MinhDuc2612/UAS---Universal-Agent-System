/**
 * UAS — Google Gemini provider adapter (IN-004).
 *
 * Implements `ProviderAdapter` over the Gemini REST API
 * (`/v1beta/models/:model:generateContent` + `:streamGenerateContent?alt=sse`):
 * chat, streaming (SSE), and tool calling.
 *
 * - Credentials come from a pluggable `ProviderAuth` (IN-014) or, for
 *   back-compat, a direct `apiKey`. The key is only ever sent in the
 *   `x-goog-api-key` header — never logged.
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
  UasId,
} from './interface.js';
import {
  defaultFetch,
  readJson,
  requireInlineImage,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  callSignal,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import { detectProfile, knownModels } from './capabilities.js';
import { ApiKeyAuth, NoAuth, type ProviderAuth } from './auth.js';

export const DEFAULT_BASE_URL = 'https://generativelanguage.googleapis.com';

export interface GeminiOptions {
  /**
   * Pluggable auth (IN-014). When provided, its headers are used. Defaults
   * to an `x-goog-api-key` API-key auth built from `apiKey`.
   */
  auth?: ProviderAuth;
  /**
   * API key (from config/secrets). Back-compat shorthand for
   * `auth: new ApiKeyAuth(key, 'x-goog-api-key')`. Never logged.
   */
  apiKey?: string;
  /** API base URL. Defaults to `https://generativelanguage.googleapis.com`. */
  baseUrl?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** A known Gemini model id (offline capability table). */
export const KNOWN_GEMINI_MODELS: readonly UasId[] = ['gemini-2.0-flash', 'gemini-1.5-pro', 'gemini-1.5-flash'];

interface GeminiModelsResponse {
  models?: Array<{ name: string }>;
  nextPageToken?: string;
}

interface GeminiPart {
  text?: string;
  inlineData?: { mimeType: string; data: string };
  functionCall?: { name: string; args?: Record<string, unknown> };
  functionResponse?:
    { name: string; response?: Record<string, unknown> } | { name: string; response?: Record<string, unknown> }[];
}

interface GeminiTool {
  functionDeclarations: Array<{ name: string; description?: string; parameters?: Record<string, unknown> }>;
}

interface GeminiRequest {
  contents: Array<{ role: string; parts: GeminiPart[] }>;
  systemInstruction?: { parts: GeminiPart[] };
  tools?: GeminiTool[];
  generationConfig?: Record<string, unknown>;
}

interface GeminiCandidate {
  content?: { role?: string; parts?: GeminiPart[] };
  finishReason?: string;
}

interface GeminiResponse {
  candidates?: GeminiCandidate[];
  usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id = 'gemini';
  readonly name = 'Google Gemini';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = knownModels('gemini', KNOWN_GEMINI_MODELS);

  constructor(options: GeminiOptions = {}) {
    this.auth = options.auth ?? (options.apiKey ? new ApiKeyAuth(options.apiKey, 'x-goog-api-key') : new NoAuth());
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
      const ids: string[] = [];
      let pageToken: string | undefined;
      // The Gemini model list is paginated; follow nextPageToken (capped).
      for (let page = 0; page < 10; page += 1) {
        const query = pageToken !== undefined ? `?pageToken=${encodeURIComponent(pageToken)}` : '';
        const res = await this.fetch(`${this.baseUrl}/v1beta/models${query}`, {
          headers: { ...this.auth.headers() },
          signal: AbortSignal.timeout(10_000),
        });
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        const data = await readJson<GeminiModelsResponse>(res);
        for (const m of data.models ?? []) ids.push(m.name.replace(/^models\//, ''));
        pageToken = data.nextPageToken;
        if (pageToken === undefined) break;
      }
      const models = ids.map((id) => this.toModelInfo(id));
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
    const body = this.buildBody(request);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1beta/models/${request.model}:generateContent`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<GeminiResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const body = this.buildBody(request);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1beta/models/${request.model}:streamGenerateContent?alt=sse`, {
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

    for await (const frame of sseFrames(res.body)) {
      let data: GeminiResponse;
      try {
        data = JSON.parse(frame.data) as GeminiResponse;
      } catch {
        continue;
      }
      const candidate = data.candidates?.[0];
      for (const part of candidate?.content?.parts ?? []) {
        if (part.text) {
          text += part.text;
          yield { type: 'textDelta', text: part.text };
        }
        const fc = part.functionCall;
        if (fc) {
          const id = `gemini_${toolCalls.length}`;
          toolCalls.push({ type: 'toolCall', id, name: fc.name, input: fc.args ?? {} });
          yield { type: 'toolCallStart', id, name: fc.name };
        }
      }
      if (candidate?.finishReason) stopReason = mapFinishReason(candidate.finishReason);
      if (data.usageMetadata) {
        usage.inputTokens = data.usageMetadata.promptTokenCount ?? 0;
        usage.outputTokens = data.usageMetadata.candidatesTokenCount ?? 0;
      }
    }

    const content: ContentBlock[] = [];
    if (text.length > 0) content.push({ type: 'text', text });
    content.push(...toolCalls);
    yield { type: 'done', response: { model: request.model, content, stopReason, usage, raw: { id: 'stream' } } };
  }

  private headers(): Record<string, string> {
    return { 'content-type': 'application/json', ...this.auth.headers() };
  }

  private buildBody(request: ChatRequest): GeminiRequest {
    const systemMessages = request.messages.filter((m) => m.role === 'system');
    const body: GeminiRequest = {
      contents: request.messages.filter((m) => m.role !== 'system').map((m) => this.toGeminiMessage(m)),
    };
    const systemText = systemMessages
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (systemText.length > 0) body.systemInstruction = { parts: [{ text: systemText }] };
    const generationConfig: Record<string, unknown> = {};
    if (request.maxTokens !== undefined) generationConfig.maxOutputTokens = request.maxTokens;
    if (request.temperature !== undefined) generationConfig.temperature = request.temperature;
    if (Object.keys(generationConfig).length > 0) body.generationConfig = generationConfig;
    if (request.tools && request.tools.length > 0) {
      body.tools = [
        {
          functionDeclarations: request.tools.map((t) => ({
            name: t.name,
            description: t.description,
            parameters: t.parameters as unknown as Record<string, unknown>,
          })),
        },
      ];
    }
    return body;
  }

  private toGeminiMessage(message: ChatMessage): { role: string; parts: GeminiPart[] } {
    if (message.role === 'assistant') {
      const parts: GeminiPart[] = [];
      for (const b of message.content) {
        if (b.type === 'toolCall') parts.push({ functionCall: { name: b.name, args: b.input } });
        else if (b.type === 'text') parts.push({ text: b.text });
      }
      return { role: 'model', parts };
    }
    if (message.role === 'tool') {
      const parts: GeminiPart[] = message.content.map((b) =>
        b.type === 'toolResult'
          ? { functionResponse: { name: b.toolCallId, response: { content: b.content } } }
          : { text: b.type === 'text' ? b.text : JSON.stringify(b) }
      );
      return { role: 'user', parts };
    }
    // system / user
    const parts: GeminiPart[] = message.content.map((b) =>
      b.type === 'text'
        ? { text: b.text }
        : b.type === 'image'
          ? { inlineData: requireInlineImage(b.url, 'Gemini') }
          : { text: JSON.stringify(b) }
    );
    return { role: 'user', parts };
  }

  private toResponse(model: UasId, data: GeminiResponse): ChatResponse {
    const candidate = data.candidates?.[0];
    const content: ContentBlock[] = [];
    for (const part of candidate?.content?.parts ?? []) {
      if (part.text) content.push({ type: 'text', text: part.text });
      const fc = part.functionCall;
      if (fc) content.push({ type: 'toolCall', id: `gemini_${content.length}`, name: fc.name, input: fc.args ?? {} });
    }
    return {
      model,
      content,
      stopReason: mapFinishReason(candidate?.finishReason ?? null),
      usage: {
        inputTokens: data.usageMetadata?.promptTokenCount ?? 0,
        outputTokens: data.usageMetadata?.candidatesTokenCount ?? 0,
      },
      raw: data,
    };
  }
}

function mapFinishReason(reason: string | null | undefined): ChatResponse['stopReason'] {
  switch (reason) {
    case 'MAX_TOKENS':
      return 'maxTokens';
    case 'SAFETY':
    case 'RECITATION':
      return 'refusal';
    case 'STOP':
    case null:
    case undefined:
      return 'end';
    default:
      return 'end';
  }
}
