/** Provider switches and environment-only credentials (Phase 7d). */
import { readGlobalConfig, updateGlobalConfig, type UasConfig } from '../infrastructure/config/index.js';

export const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;
export const KEY_ENV: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
  openrouter: 'OPENROUTER_API_KEY',
};

function entry(providers: unknown, id: string): Record<string, unknown> | undefined {
  if (typeof providers !== 'object' || providers === null) return undefined;
  const value = (providers as Record<string, unknown>)[id];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** Nothing is on until the user explicitly enables it. */
export function isProviderOn(config: UasConfig, id: string): boolean {
  return entry(config.providers, id)?.['enabled'] === true;
}

/** The environment variable for a provider key; Ollama needs none. */
export function keyEnvName(config: UasConfig, id: string): string | undefined {
  if (id === 'ollama') return undefined;
  const named = entry(config.providers, id)?.['apiKeyEnv'];
  if (typeof named === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(named)) return named;
  return KEY_ENV[id] ?? `UAS_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
}

/** Read only the environment (including the runtime copy loaded from .env), never config apiKey. */
export function providerKey(
  config: UasConfig,
  id: string,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const name = keyEnvName(config, id);
  if (name === undefined) return undefined;
  const value = env[name] ?? entry(config.providers, id)?.['apiKeyRuntime'];
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** The providers object exactly as saved, without runtime secrets or other layers. */
export function savedProviders(globalDir: string): Record<string, Record<string, unknown>> {
  const providers = readGlobalConfig(globalDir)['providers'];
  return typeof providers === 'object' && providers !== null && !Array.isArray(providers)
    ? (providers as Record<string, Record<string, unknown>>)
    : {};
}

/** Change one provider; undefined removes a field. */
export function updateSavedProvider(globalDir: string, id: string, patch: Record<string, unknown>): void {
  if (!PROVIDER_ID.test(id)) throw new Error(`Invalid provider id "${id}"`);
  const providers = savedProviders(globalDir);
  const next: Record<string, unknown> = { ...(providers[id] ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  updateGlobalConfig(globalDir, { providers: { ...providers, [id]: next } });
}

export function setProviderOn(globalDir: string, id: string, on: boolean): void {
  updateSavedProvider(globalDir, id, { enabled: on });
}
