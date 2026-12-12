/**
 * UAS — Anthropic provider adapter (IN-002).
 *
 * Implements `ProviderAdapter` over the Anthropic Messages API
 * (`/v1/messages`): chat, streaming (SSE), and tool calling.
 *
 * - Credentials come from a pluggable `ProviderAuth` (IN-014) or, for
 *   back-compat, a direct `apiKey`. The key is only ever sent in the
 *   `x-api-key` header — never logged.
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
  inlineImage,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  callSignal,
  DEFAULT_TIMEOUT_MS,
} from './http.js';
import { detectProfile, knownModels } from './capabilities.js';
import { ApiKeyAuth, NoAuth, type ProviderAuth } from './auth.js';

const ANTHROPIC_VERSION = '2023-06-01';
export const DEFAULT_BASE_URL = 'https://api.anthropic.com';

export interface AnthropicOptions {
  /**
   * Pluggable auth (IN-014). When provided, its headers are used. Defaults
   * to an `x-api-key` API-key auth built from `apiKey`.
   */
  auth?: ProviderAuth;
  /**
   * API key (from config/secrets). Back-compat shorthand for
   * `auth: new ApiKeyAuth(key, 'x-api-key')`. Never logged.
   */
  apiKey?: string;
  /** API base URL. Defaults to `https://api.anthropic.com`. */
  baseUrl?: string;
  /** Injectable fetch for testing. Defaults to the platform `fetch`. */
  fetch?: FetchFn;
  /** Time limit for one chat call, ms. Defaults to `DEFAULT_TIMEOUT_MS`. */
  timeoutMs?: number;
}

/** A known Anthropic model id (offline capability table). */
export const KNOWN_ANTHROPIC_MODELS: readonly UasId[] = [
  'claude-opus-4-1',
  'claude-sonnet-4-5',
  'claude-3-5-haiku-20241022',
];

interface AnthropicModelsResponse {
  data: Array<{ id: string; display_name?: string }>;
}

interface AnthropicTool {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

interface AnthropicContentBlock {
  type: string;
  text?: string;
  id?: string;
  name?: string;
  input?: unknown;
  tool_use_id?: string;
  content?: string | AnthropicContentBlock[];
  is_error?: boolean;
  source?: { type: 'base64'; media_type: string; data: string } | { type: 'url'; url: string };
}

interface AnthropicMessage {
  role: string;
  content: string | AnthropicContentBlock[];
}

interface AnthropicResponse {
  id: string;
  type: string;
  role: string;
  content: AnthropicContentBlock[];
  stop_reason: string | null;
  usage: { input_tokens: number; output_tokens: number };
}

interface AnthropicStreamEvent {
  type: string;
  index?: number;
  content_block?: AnthropicContentBlock;
  delta?: { type: string; text?: string; partial_json?: string };
  message?: AnthropicResponse;
  error?: { type: string; message: string };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = 'anthropic';
  readonly name = 'Anthropic';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  /** Offline cache of discovered models (lets listModels work without network). */
  private modelCache: readonly ModelInfo[] = knownModels('anthropic', KNOWN_ANTHROPIC_MODELS);

  constructor(options: AnthropicOptions) {
    this.auth = options.auth ?? (options.apiKey ? new ApiKeyAuth(options.apiKey, 'x-api-key') : new NoAuth());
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
      const res = await this.fetch(`${this.baseUrl}/v1/models`, {
        headers: { 'anthropic-version': ANTHROPIC_VERSION, ...this.auth.headers() },
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<AnthropicModelsResponse>(res);
      const models = (data.data ?? []).map((m) => this.toModelInfo(m.id, m.display_name));
      this.modelCache = models;
      return models;
    } catch {
      // Offline: fall back to the cache (local-first guarantee).
      return this.modelCache;
    }
  }

  private toModelInfo(id: string, displayName?: string): ModelInfo {
    const profile = detectProfile(this.id, id);
    return {
      id,
      name: displayName ?? id,
      capabilities: profile.capabilities,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
      ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
    };
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    const body = this.buildBody(request);
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify(body),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      throw toProviderErrorFromUnknown(err);
    }
    if (!res.ok) throw await toProviderError(res);
    const data = await readJson<AnthropicResponse>(res);
    return this.toResponse(request.model, data);
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    const body = { ...this.buildBody(request), stream: true };
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/messages`, {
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

    // Accumulate the response from SSE deltas.
    let text = '';
    let stopReason: ChatResponse['stopReason'] = 'end';
    const toolCalls: ContentBlock[] = [];
    const partialTools = new Map<number, { id: UasId; name: string; json: string }>();
    let usage = { inputTokens: 0, outputTokens: 0 };

    for await (const frame of sseFrames(res.body)) {
      let ev: AnthropicStreamEvent;
      try {
        ev = JSON.parse(frame.data) as AnthropicStreamEvent;
      } catch {
        continue;
      }
      switch (ev.type) {
        case 'content_block_start': {
          const block = ev.content_block;
          if (block?.type === 'tool_use' && ev.index !== undefined) {
            partialTools.set(ev.index, { id: block.id ?? '', name: block.name ?? '', json: '' });
            yield { type: 'toolCallStart', id: block.id ?? '', name: block.name ?? '' };
          }
          break;
        }
        case 'content_block_delta': {
          const delta = ev.delta;
          if (delta?.type === 'text_delta' && delta.text) {
            text += delta.text;
            yield { type: 'textDelta', text: delta.text };
          } else if (delta?.type === 'input_json_delta' && delta.partial_json && ev.index !== undefined) {
            const partial = partialTools.get(ev.index);
            if (partial) {
              partial.json += delta.partial_json;
              yield { type: 'toolCallDelta', id: partial.id, inputJsonDelta: delta.partial_json };
            }
          }
          break;
        }
        case 'message_delta': {
          const delta = ev.delta as { stop_reason?: string | null } | undefined;
          if (delta?.stop_reason) stopReason = mapStopReason(delta.stop_reason);
          const u = ev.message?.usage ?? (ev as { usage?: { output_tokens?: number } }).usage;
          if (u?.output_tokens !== undefined) usage.outputTokens = u.output_tokens;
          break;
        }
        case 'message_start': {
          const u = ev.message?.usage;
          if (u) usage = { inputTokens: u.input_tokens ?? 0, outputTokens: u.output_tokens ?? 0 };
          break;
        }
        case 'error': {
          yield {
            type: 'error',
            error: { code: 'server', message: ev.error?.message ?? 'stream error', retryable: true },
          };
          return;
        }
        default:
          break;
      }
    }

    for (const partial of partialTools.values()) {
      toolCalls.push({ type: 'toolCall', id: partial.id, name: partial.name, input: safeParse(partial.json) });
    }
    const content: ContentBlock[] = [];
    if (text.length > 0) content.push({ type: 'text', text });
    content.push(...toolCalls);
    yield {
      type: 'done',
      response: { model: request.model, content, stopReason, usage, raw: { id: 'stream' } },
    };
  }

  private headers(): Record<string, string> {
    return {
      'content-type': 'application/json',
      ...this.auth.headers(),
      'anthropic-version': ANTHROPIC_VERSION,
    };
  }

  private buildBody(request: ChatRequest): Record<string, unknown> {
    // Anthropic takes the system prompt as a top-level field, not a message.
    const systemMessages = request.messages.filter((m) => m.role === 'system');
    const messages = request.messages.filter((m) => m.role !== 'system').map((m) => this.toAnthropicMessage(m));
    const body: Record<string, unknown> = {
      model: request.model,
      messages,
      max_tokens: request.maxTokens ?? 4096,
    };
    const systemText = systemMessages
      .flatMap((m) => m.content)
      .filter((b): b is Extract<ContentBlock, { type: 'text' }> => b.type === 'text')
      .map((b) => b.text)
      .join('\n');
    if (systemText.length > 0) body.system = systemText;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    if (request.stopSequences && request.stopSequences.length > 0) body.stop_sequences = request.stopSequences;
    if (request.tools && request.tools.length > 0) {
      body.tools = request.tools.map(toAnthropicTool);
    }
    return body;
  }

  private toAnthropicMessage(message: ChatMessage): AnthropicMessage {
    if (message.role === 'tool') {
      const blocks: AnthropicContentBlock[] = message.content.map((b) =>
        b.type === 'toolResult'
          ? {
              type: 'tool_result',
              tool_use_id: b.toolCallId,
              content: b.content,
              ...(b.isError ? { is_error: true } : {}),
            }
          : { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
      );
      return { role: 'user', content: blocks };
    }
    if (message.role === 'assistant') {
      const blocks: AnthropicContentBlock[] = message.content.map((b) =>
        b.type === 'toolCall'
          ? { type: 'tool_use', id: b.id, name: b.name, input: b.input }
          : { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
      );
      return { role: 'assistant', content: blocks };
    }
    // user
    const blocks: AnthropicContentBlock[] = message.content.map((b) => {
      if (b.type !== 'image') return { type: 'text', text: b.type === 'text' ? b.text : JSON.stringify(b) };
      // A local image is sent as data (Anthropic takes no data: URL); a web image as its URL.
      const img = inlineImage(b.url);
      return {
        type: 'image',
        source: img ? { type: 'base64', media_type: img.mimeType, data: img.data } : { type: 'url', url: b.url },
      };
    });
    return { role: 'user', content: blocks };
  }

  private toResponse(model: UasId, data: AnthropicResponse): ChatResponse {
    const content: ContentBlock[] = data.content.map((b) =>
      b.type === 'tool_use'
        ? { type: 'toolCall', id: b.id ?? '', name: b.name ?? '', input: (b.input ?? {}) as Record<string, unknown> }
        : { type: 'text', text: b.text ?? '' }
    );
    return {
      model,
      content,
      stopReason: mapStopReason(data.stop_reason),
      usage: { inputTokens: data.usage.input_tokens ?? 0, outputTokens: data.usage.output_tokens ?? 0 },
      raw: data,
    };
  }
}

function toAnthropicTool(tool: ToolDefinition): AnthropicTool {
  return {
    name: tool.name,
    description: tool.description,
    input_schema: tool.parameters as unknown as Record<string, unknown>,
  };
}

function mapStopReason(reason: string | null): ChatResponse['stopReason'] {
  switch (reason) {
    case 'tool_use':
      return 'toolCall';
    case 'max_tokens':
      return 'maxTokens';
    case 'refusal':
      return 'refusal';
    case 'end_turn':
    case 'stop_sequence':
    case null:
      return 'end';
    default:
      return 'end';
  }
}

function safeParse(json: string): Record<string, unknown> {
  if (json.trim().length === 0) return {};
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === 'object' && parsed !== null ? (parsed as Record<string, unknown>) : { value: parsed };
  } catch {
    return { raw: json };
  }
}
