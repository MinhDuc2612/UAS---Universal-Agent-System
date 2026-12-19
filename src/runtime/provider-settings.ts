/** Provider rows for CLI, doctor and Settings; never returns a secret. */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UasConfig } from '../infrastructure/config/index.js';
import { loadedFromEnvFile, parseEnvFile, writeEnvValue } from '../infrastructure/config/env-file.js';
import { ApiKeyAuth } from '../intelligence/providers/auth.js';
import { defaultFetch, type FetchFn } from '../intelligence/providers/http.js';
import { apiRoot, DEFAULT_BASE_URL as OPENAI_URL } from '../intelligence/providers/openai.js';
import { DEFAULT_BASE_URL as ANTHROPIC_URL } from '../intelligence/providers/anthropic.js';
import { DEFAULT_BASE_URL as GEMINI_URL } from '../intelligence/providers/gemini.js';
import { disabledReason } from '../intelligence/providers/subscription.js';
import { providerEndpoint, subscriptionPlans } from './factory.js';
import { isProviderOn, keyEnvName, providerKey, savedProviders, updateSavedProvider } from './provider-switches.js';

export type Credential = 'shell' | 'envFile' | 'login' | 'none' | 'not-needed';
export interface ProviderRow {
  readonly id: string;
  readonly name: string;
  readonly kind: 'api' | 'local' | 'custom' | 'plan';
  readonly enabled: boolean;
  readonly locked: boolean;
  readonly credential: Credential;
  readonly keyEnv?: string;
  readonly baseUrl?: string;
  readonly note?: string;
}

const NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic API',
  openai: 'OpenAI API',
  gemini: 'Gemini API',
  ollama: 'Ollama (local)',
};
const BUILTIN = new Set(Object.keys(NAMES));
type Env = Record<string, string | undefined>;

function keyRow(config: UasConfig, id: string, kind: 'api' | 'local' | 'custom', env: Env): ProviderRow {
  const enabled = isProviderOn(config, id);
  const keyEnv = keyEnvName(config, id);
  const hasKey = providerKey(config, id, env) !== undefined;
  const credential: Credential =
    keyEnv === undefined ? 'not-needed' : !hasKey ? 'none' : loadedFromEnvFile.has(keyEnv) ? 'envFile' : 'shell';
  const baseUrl = kind === 'api' ? undefined : providerEndpoint(config, id);
  const configured = (config.providers as Record<string, Record<string, unknown>>)[id];
  const name =
    typeof configured?.['name'] === 'string' ? configured['name'] : (NAMES[id] ?? (id === 'nim' ? 'UAS' : id));
  return {
    id,
    name,
    kind,
    enabled,
    locked: false,
    credential,
    ...(keyEnv !== undefined ? { keyEnv } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(kind === 'api' && enabled && !hasKey ? { note: `Needs a key: set ${keyEnv ?? ''} or add it in Settings` } : {}),
  };
}

/** Every API, local provider, custom endpoint and plan in display order. */
export async function providerRows(
  config: UasConfig,
  options: { env?: Env; signedIn?: (id: string) => Promise<boolean> } = {}
): Promise<ProviderRow[]> {
  const env = options.env ?? process.env;
  const rows: ProviderRow[] = ['anthropic', 'openai', 'gemini'].map((id) => keyRow(config, id, 'api', env));
  rows.push(keyRow(config, 'ollama', 'local', env));
  for (const id of Object.keys(config.providers)) {
    if (BUILTIN.has(id) || providerEndpoint(config, id) === undefined) continue;
    rows.push(keyRow(config, id, 'custom', env));
  }
  for (const { adapter } of subscriptionPlans(config)) {
    if (adapter.grant === 'key') continue; // a key from sign-in: shown on its provider's key row
    const reason = disabledReason(adapter);
    const locked = reason !== undefined;
    const enabled = isProviderOn(config, adapter.id);
    const signedIn = options.signedIn !== undefined ? await options.signedIn(adapter.id) : false;
    const note = locked
      ? adapter.terms !== 'allowed' || adapter.oauth === undefined
        ? adapter.termsNote
        : reason
      : enabled && !signedIn
        ? `Needs sign-in: uas auth login ${adapter.id}`
        : undefined;
    rows.push({
      id: adapter.id,
      name: adapter.name,
      kind: 'plan',
      enabled,
      locked,
      credential: signedIn ? 'login' : 'none',
      ...(note !== undefined ? { note } : {}),
    });
  }
  return rows;
}

function modelListRequest(id: string, key: string, baseUrl: string): { url: string; headers: Record<string, string> } {
  if (id === 'anthropic') {
    return {
      url: `${apiRoot(baseUrl)}/v1/models`,
      headers: { 'anthropic-version': '2023-06-01', ...new ApiKeyAuth(key, 'x-api-key').headers() },
    };
  }
  if (id === 'gemini') {
    return {
      url: `${baseUrl.replace(/\/+$/, '')}/v1beta/models`,
      headers: new ApiKeyAuth(key, 'x-goog-api-key').headers(),
    };
  }
  if (id === 'openrouter') {
    // The model list is public, so ask about the key itself.
    return { url: `${apiRoot(baseUrl)}/v1/key`, headers: new ApiKeyAuth(key).headers() };
  }
  return { url: `${apiRoot(baseUrl)}/v1/models`, headers: new ApiKeyAuth(key).headers() };
}

/** Check a key once; adapter caches must not turn a bad key into a success. */
export async function checkKey(
  id: string,
  key: string,
  baseUrl: string,
  fetchFn: FetchFn = defaultFetch
): Promise<{ works: boolean; error?: string }> {
  const { url, headers } = modelListRequest(id, key, baseUrl);
  try {
    const res = await fetchFn(url, { headers, signal: AbortSignal.timeout(10_000) });
    return res.ok ? { works: true } : { works: false, error: `The provider answered HTTP ${res.status}` };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return { works: false, error: message.split(key).join('***') };
  }
}

/** Move legacy config apiKey values to .env without overwriting a different saved key. */
export function moveConfigKeysToEnv(globalDir: string, config: UasConfig): { moved: string[]; kept: string[] } {
  const envPath = join(globalDir, '.env');
  const moved: string[] = [];
  const kept: string[] = [];
  for (const [id, saved] of Object.entries(savedProviders(globalDir))) {
    const key = saved['apiKey'];
    if (typeof key !== 'string' || key === '') continue;
    const name = keyEnvName(config, id);
    if (name === undefined) continue;
    const current = existsSync(envPath) ? parseEnvFile(readFileSync(envPath, 'utf8')).get(name) : undefined;
    if (current !== undefined && current !== key) {
      kept.push(id);
      continue;
    }
    if (current === undefined) writeEnvValue(envPath, name, key);
    updateSavedProvider(globalDir, id, { apiKey: undefined, apiKeyEnv: name });
    moved.push(id);
  }
  return { moved, kept };
}

export const PROVIDER_DEFAULT_URLS: Readonly<Record<string, string>> = {
  anthropic: ANTHROPIC_URL,
  openai: OPENAI_URL,
  gemini: GEMINI_URL,
};
