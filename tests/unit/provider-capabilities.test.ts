import { describe, expect, it } from 'vitest';
import {
  CapabilityError,
  capabilityLimitations,
  detectCapabilities,
  detectProfile,
  knownModels,
  requireCapability,
} from '../../src/intelligence/providers/capabilities.js';

describe('capability detection (IN-008)', () => {
  it('detects full capabilities for a known Anthropic model', () => {
    const cap = detectCapabilities('anthropic', 'claude-sonnet-4-5');
    expect(cap).toEqual({ toolCalling: true, streaming: true, multimodal: true, structuredOutput: true });
  });

  it('detects a multimodal-limited profile for gpt-3.5', () => {
    const cap = detectCapabilities('openai', 'gpt-3.5-turbo');
    expect(cap.toolCalling).toBe(true);
    expect(cap.multimodal).toBe(false);
  });

  it('detects a no-tool-calling profile for a small Ollama model', () => {
    const cap = detectCapabilities('ollama', 'gemma2:2b');
    expect(cap.toolCalling).toBe(false);
    expect(cap.streaming).toBe(true);
  });

  it('falls back to a conservative (no-capability) profile for unknown models', () => {
    const cap = detectCapabilities('anthropic', 'totally-unknown-model');
    expect(cap).toEqual({ toolCalling: false, streaming: false, multimodal: false, structuredOutput: false });
  });

  it('falls back to conservative for an unknown provider', () => {
    const cap = detectCapabilities('mystery', 'some-model');
    expect(cap.toolCalling).toBe(false);
  });

  it('detectProfile exposes context/output limits when known', () => {
    const profile = detectProfile('anthropic', 'claude-sonnet-4-5');
    expect(profile.maxContextTokens).toBe(200_000);
    expect(profile.maxOutputTokens).toBe(64_000);
    const unknown = detectProfile('anthropic', 'nope');
    expect(unknown.maxContextTokens).toBeUndefined();
  });

  it('knownModels builds ModelInfo with detected capabilities', () => {
    const models = knownModels('anthropic', ['claude-sonnet-4-5', 'unknown-x']);
    expect(models[0]?.capabilities.toolCalling).toBe(true);
    expect(models[0]?.maxContextTokens).toBe(200_000);
    expect(models[1]?.capabilities.toolCalling).toBe(false);
    expect(models[1]?.maxContextTokens).toBeUndefined();
  });

  it('capabilityLimitations lists exactly the missing capabilities', () => {
    const missing = capabilityLimitations({
      toolCalling: false,
      streaming: true,
      multimodal: false,
      structuredOutput: true,
    });
    expect([...missing].sort()).toEqual(['multimodal', 'toolCalling']);
    expect(
      capabilityLimitations({ toolCalling: true, streaming: true, multimodal: true, structuredOutput: true })
    ).toEqual([]);
  });

  it('requireCapability passes when the capability is declared', () => {
    expect(() =>
      requireCapability(
        { toolCalling: true, streaming: true, multimodal: false, structuredOutput: false },
        'toolCalling',
        'test'
      )
    ).not.toThrow();
  });

  it('requireCapability throws a descriptive CapabilityError when missing', () => {
    const cap = { toolCalling: false, streaming: false, multimodal: false, structuredOutput: false };
    expect(() => requireCapability(cap, 'toolCalling', 'agent loop')).toThrow(CapabilityError);
    expect(() => requireCapability(cap, 'toolCalling', 'agent loop')).toThrow(/does not support "toolCalling"/);
    // Lists the limitations too.
    expect(() => requireCapability(cap, 'toolCalling', 'agent loop')).toThrow(/streaming/);
  });
});
