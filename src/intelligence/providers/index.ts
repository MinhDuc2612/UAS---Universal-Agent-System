/**
 * UAS — Provider layer barrel (M3).
 *
 * Public entry point for the provider adapters, router, and capability
 * detection. Re-exports the `ProviderAdapter` contract (IN-001) and the
 * M3 adapters (IN-002 Anthropic, IN-003 OpenAI + compat, IN-005 Ollama),
 * the model router (IN-007), and capability detection (IN-008).
 */
export type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelCapabilities,
  ModelInfo,
  ProviderAdapter,
  ProviderError,
  Role,
  StreamEvent,
  ToolDefinition,
  ToolParameterSchema,
  UasId,
  UsageStats,
} from './interface.js';

export {
  defaultFetch,
  readJson,
  sseFrames,
  ndjson,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
  type FetchInit,
  type SseFrame,
} from './http.js';

export {
  detectProfile,
  detectCapabilities,
  knownModels,
  capabilityLimitations,
  requireCapability,
  CapabilityError,
  type CapabilityProfile,
} from './capabilities.js';

export { ApiKeyAuth, NoAuth, apiKeyAuth, type AuthKind, type ProviderAuth } from './auth.js';
export { AnthropicAdapter, KNOWN_ANTHROPIC_MODELS, type AnthropicOptions } from './anthropic.js';
export { OpenAIAdapter, KNOWN_OPENAI_MODELS, type OpenAIOptions } from './openai.js';
export { OllamaAdapter, type OllamaOptions } from './ollama.js';
export { GeminiAdapter, KNOWN_GEMINI_MODELS, type GeminiOptions } from './gemini.js';
export { CustomEndpointAdapter, type CustomEndpointOptions } from './custom.js';
export { ModelRouter, type RouteRule, type ModelPrice, type CostEntry, type RouterOptions } from './router.js';
