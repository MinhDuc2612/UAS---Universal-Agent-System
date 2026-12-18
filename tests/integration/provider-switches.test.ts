import { afterEach, describe, expect, it, vi } from 'vitest';
import { buildProviderRouter } from '../../src/runtime/factory.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';

const cfg = (raw: Record<string, unknown>) => UasConfigSchema.parse(raw);
const ids = (raw: Record<string, unknown>) => [...buildProviderRouter(cfg(raw)).providerIds].sort();
afterEach(() => vi.unstubAllEnvs());

describe('Phase 7d: nothing is on by default', () => {
  it('registers no provider with an empty config, even with keys in the environment', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
    expect(ids({})).toEqual([]);
  });

  it('registers only enabled providers with what they need', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', 'sk-test');
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    expect(ids({ providers: { anthropic: { enabled: true }, openai: {}, ollama: { enabled: true } } })).toEqual([
      'anthropic',
      'ollama',
    ]);
  });

  it('does not register a hosted provider that is on but has no key', () => {
    vi.stubEnv('GEMINI_API_KEY', '');
    expect(ids({ providers: { gemini: { enabled: true } } })).toEqual([]);
  });

  it('ignores apiKey in config.json', () => {
    vi.stubEnv('ANTHROPIC_API_KEY', '');
    expect(ids({ providers: { anthropic: { enabled: true, apiKey: 'sk-config' } } })).toEqual([]);
  });

  it('registers a custom endpoint only when it is on', () => {
    expect(ids({ providers: { lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1' } } })).toEqual([]);
    expect(ids({ providers: { lmstudio: { baseUrl: 'http://127.0.0.1:1234/v1', enabled: true } } })).toEqual([
      'lmstudio',
    ]);
  });

  it('a plan switch with no baseUrl is not a custom endpoint', () => {
    expect(ids({ providers: { claude: { enabled: true } } })).toEqual([]);
  });

  it('gives a clear error when no provider is on', async () => {
    await expect(buildProviderRouter(cfg({})).chat({ model: 'llama3', messages: [] })).rejects.toThrow(
      'No provider is on'
    );
  });
});
