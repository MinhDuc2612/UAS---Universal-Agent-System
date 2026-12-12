/**
 * UAS — Capability detection (IN-008).
 *
 * Per-model capabilities are *detected and declared, never assumed*. Unknown
 * models fall back to a conservative profile (no capabilities) so callers are
 * forced to check `ModelInfo.capabilities` before relying on tool calling,
 * streaming, multimodal input, or structured output.
 *
 * `requireCapability` surfaces limitations with a descriptive error when a
 * caller attempts to use a capability the model does not declare.
 */
import type { ModelCapabilities, ModelInfo, UasId } from './interface.js';

/** A detected capability profile for a model. */
export interface CapabilityProfile {
  capabilities: ModelCapabilities;
  maxContextTokens?: number;
  maxOutputTokens?: number;
}

interface KnownModel {
  match: RegExp;
  profile: CapabilityProfile;
}

/**
 * Known-model capability tables, keyed by provider id. Patterns are matched
 * against the provider-scoped model id. This is the offline "detection" table
 * (live auto-discovery is IN-009, P1).
 */
const TABLES: Record<UasId, readonly KnownModel[]> = {
  anthropic: [
    {
      match: /^claude-/,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
        maxContextTokens: 200_000,
        maxOutputTokens: 64_000,
      },
    },
  ],
  openai: [
    {
      match: /^gpt-4o/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
        maxContextTokens: 128_000,
        maxOutputTokens: 16_384,
      },
    },
    {
      match: /^gpt-3\.5/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: true },
        maxContextTokens: 16_385,
        maxOutputTokens: 4_096,
      },
    },
    {
      // Newer chat models (gpt-4.1, gpt-5, o-series) take images.
      match: /^(gpt-|o\d|chatgpt-)/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
        maxContextTokens: 128_000,
      },
    },
  ],
  ollama: [
    // Vision models first (IN-013): "qwen2.5vl:3b" is small but still sees images.
    {
      match: /llava|moondream/i,
      profile: {
        capabilities: { toolCalling: false, streaming: true, multimodal: true, structuredOutput: false },
        maxContextTokens: 4_096,
      },
    },
    {
      match: /vision|-vl\b|vl:|minicpm-v|gemma3(?!:1b)/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: false },
        maxContextTokens: 8_192,
      },
    },
    {
      match: /:2b|:3b|:1b/i,
      profile: {
        capabilities: { toolCalling: false, streaming: true, multimodal: false, structuredOutput: false },
        maxContextTokens: 4_096,
      },
    },
    {
      match: /llama|qwen|mistral|mixtral|gemma|:7b|:8b|:13b|:70b/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
        maxContextTokens: 8_192,
      },
    },
  ],
  gemini: [
    {
      match: /^gemini-/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: false },
        maxContextTokens: 1_000_000,
        maxOutputTokens: 8_192,
      },
    },
  ],
  custom: [
    {
      // An OpenAI-compatible endpoint: assume the same shape as gpt-4o. The
      // user can override per-model via config; this is the conservative default.
      match: /^(gpt-|o\d|chatgpt-)/i,
      profile: {
        capabilities: { toolCalling: true, streaming: true, multimodal: true, structuredOutput: true },
        maxContextTokens: 128_000,
        maxOutputTokens: 16_384,
      },
    },
  ],
};

/** Conservative default: an unknown model declares no capabilities. */
const CONSERVATIVE: ModelCapabilities = {
  toolCalling: false,
  streaming: false,
  multimodal: false,
  structuredOutput: false,
};

/** Detect the capability profile for a provider/model pair. */
export function detectProfile(providerId: UasId, modelId: UasId): CapabilityProfile {
  const table = TABLES[providerId] ?? [];
  for (const entry of table) {
    if (entry.match.test(modelId)) return entry.profile;
  }
  return { capabilities: CONSERVATIVE };
}

/** Whether a model takes images, from the tables; undefined when no table knows it (try it: it may). */
export function seesImages(providerId: UasId, modelId: UasId): boolean | undefined {
  return (TABLES[providerId] ?? []).find((e) => e.match.test(modelId))?.profile.capabilities.multimodal;
}

/** Detect the capabilities for a provider/model pair (never assumed). */
export function detectCapabilities(providerId: UasId, modelId: UasId): ModelCapabilities {
  return detectProfile(providerId, modelId).capabilities;
}

/** Build `ModelInfo` entries for a set of model ids, with detected capabilities. */
export function knownModels(providerId: UasId, ids: readonly UasId[]): readonly ModelInfo[] {
  return ids.map((id) => {
    const profile = detectProfile(providerId, id);
    return {
      id,
      name: id,
      capabilities: profile.capabilities,
      ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
      ...(profile.maxOutputTokens !== undefined ? { maxOutputTokens: profile.maxOutputTokens } : {}),
    };
  });
}

/** List the capabilities a model does NOT declare (surfaced limitations). */
export function capabilityLimitations(cap: ModelCapabilities): readonly string[] {
  const missing: string[] = [];
  if (!cap.toolCalling) missing.push('toolCalling');
  if (!cap.streaming) missing.push('streaming');
  if (!cap.multimodal) missing.push('multimodal');
  if (!cap.structuredOutput) missing.push('structuredOutput');
  return missing;
}

/** Thrown when a caller uses a capability the model does not declare. */
export class CapabilityError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CapabilityError';
  }
}

/**
 * Assert the model declares a required capability, throwing a descriptive
 * `CapabilityError` (listing all limitations) when it does not.
 */
export function requireCapability(cap: ModelCapabilities, required: keyof ModelCapabilities, context: string): void {
  if (!cap[required]) {
    throw new CapabilityError(
      `Model does not support "${required}" (requested in ${context}). Limitations: ${capabilityLimitations(cap).join(', ') || 'none'}.`
    );
  }
}
