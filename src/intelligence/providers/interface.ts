/**
 * UAS — Provider adapter interface (IN-001, public SDK).
 *
 * Model-agnostic contract that every model provider adapter (Anthropic,
 * OpenAI-compatible, Ollama, custom endpoints) must implement. Third parties
 * can implement and register an adapter without core changes.
 *
 * Capabilities are declared, never assumed (IN-008): callers must check
 * `ModelInfo.capabilities` before relying on tool calling, streaming,
 * structured output, or multimodal input.
 */
import type { UasId } from '../../types/index.js';

export type { UasId };

/** Declared capabilities of a model (IN-008). */
export interface ModelCapabilities {
  /** Model can emit tool calls and accept tool results. */
  toolCalling: boolean;
  /** Provider supports token streaming. */
  streaming: boolean;
  /** Model accepts images (or other non-text) input. */
  multimodal: boolean;
  /** Provider supports constrained/structured output. */
  structuredOutput: boolean;
}

/** Static description of a model exposed by a provider. */
export interface ModelInfo {
  /** Provider-scoped model id (e.g. `claude-sonnet-4-5`, `llama3.1:8b`). */
  readonly id: UasId;
  /** Human-readable name. */
  readonly name: string;
  readonly capabilities: ModelCapabilities;
  /** Maximum context window in tokens, when known. */
  readonly maxContextTokens?: number;
  /** Maximum output tokens, when known. */
  readonly maxOutputTokens?: number;
  /** The provider that serves the model (set by `ModelRouter.listModels`). */
  readonly provider?: UasId;
}

export type Role = 'system' | 'user' | 'assistant' | 'tool';

/** A single content block in a message. */
export type ContentBlock =
  | { readonly type: 'text'; readonly text: string }
  | { readonly type: 'image'; readonly url: string; readonly mimeType: string }
  | { readonly type: 'toolCall'; readonly id: UasId; readonly name: string; readonly input: Record<string, unknown> }
  | { readonly type: 'toolResult'; readonly toolCallId: UasId; readonly content: string; readonly isError?: boolean };

export interface ChatMessage {
  readonly role: Role;
  readonly content: readonly ContentBlock[];
}

/** JSON Schema (subset) describing a tool parameter object. */
export interface ToolParameterSchema {
  readonly type: 'object';
  readonly properties?: Record<string, unknown>;
  readonly required?: readonly string[];
}

/** Tool definition passed to the model. */
export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly parameters: ToolParameterSchema;
}

export interface ChatRequest {
  readonly model: UasId;
  readonly messages: readonly ChatMessage[];
  readonly tools?: readonly ToolDefinition[];
  /** Sampling temperature. */
  readonly temperature?: number;
  /** Max output tokens. */
  readonly maxTokens?: number;
  /** Stop sequences. */
  readonly stopSequences?: readonly string[];
  /** Optional request id for tracing/observability. */
  readonly requestId?: UasId;
  /** Cancels the call. Adapters also apply their own time limit. */
  readonly signal?: AbortSignal;
}

export interface UsageStats {
  readonly inputTokens: number;
  readonly outputTokens: number;
}

/** One assistant turn: text and/or tool calls. */
export interface ChatResponse {
  readonly model: UasId;
  readonly content: readonly ContentBlock[];
  readonly stopReason: 'end' | 'toolCall' | 'maxTokens' | 'refusal' | 'error';
  readonly usage: UsageStats;
  /** Provider-specific metadata (opaque). */
  readonly raw?: unknown;
}

/** Incremental stream event. */
export type StreamEvent =
  | { readonly type: 'textDelta'; readonly text: string }
  | { readonly type: 'toolCallStart'; readonly id: UasId; readonly name: string }
  | { readonly type: 'toolCallDelta'; readonly id: UasId; readonly inputJsonDelta: string }
  | { readonly type: 'done'; readonly response: ChatResponse }
  | { readonly type: 'error'; readonly error: ProviderError };

/** Structured provider error. */
export interface ProviderError {
  readonly code: 'auth' | 'rateLimit' | 'invalidRequest' | 'modelNotFound' | 'server' | 'network' | 'unknown';
  readonly message: string;
  readonly retryable: boolean;
  readonly raw?: unknown;
}

/**
 * Public provider adapter contract (IN-001).
 *
 * Implementations must be stateless with respect to requests: all
 * conversation state lives in the caller's messages.
 */
export interface ProviderAdapter {
  /** Stable provider id (e.g. `anthropic`, `openai`, `ollama`). */
  readonly id: UasId;
  /** Human-readable provider name. */
  readonly name: string;
  /**
   * `flat`: a subscription plan (IN-015) — usage counts against the plan's
   * quota, not money, so the router records $0. Default: metered.
   */
  readonly billing?: 'metered' | 'flat';
  /** Price per 1M tokens for a model, when the provider publishes it (OpenRouter). Config `prices` win. */
  price?(model: UasId): { readonly inputPerMTokens: number; readonly outputPerMTokens: number } | undefined;
  /**
   * List models exposed by this provider. May hit the network for
   * discovery; local-first adapters (Ollama) must also work offline.
   */
  listModels(): Promise<readonly ModelInfo[]>;
  /** Single non-streaming completion. */
  chat(request: ChatRequest): Promise<ChatResponse>;
  /** Streaming completion. Must end with a `done` or `error` event. */
  chatStream(request: ChatRequest): AsyncIterable<StreamEvent>;
}
