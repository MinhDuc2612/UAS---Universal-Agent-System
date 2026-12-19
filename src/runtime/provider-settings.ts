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

export type Credential = 'shell' | 'envFile' | 'keychain' | 'login' | 'none' | 'not-needed';
/** Rule 1: how a provider is added. (`cloud` comes in Part 3.) */
export type Way = 'key' | 'plan' | 'key-sign-in' | 'local' | 'custom';
export interface ProviderRow {
  readonly id: string;
  readonly name: string;
  /** The company the row belongs to. Settings and `uas provider list` group by it. */
  readonly group: string;
  readonly way: Way;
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
  openrouter: 'OpenRouter',
  ollama: 'Ollama (local)',
};
const BUILTIN = new Set(Object.keys(NAMES));
/** Company of each built-in way; anything else is `custom`. */
const GROUP: Readonly<Record<string, string>> = {
  anthropic: 'anthropic',
  claude: 'anthropic',
  openai: 'openai',
  chatgpt: 'openai',
  gemini: 'google',
  'gemini-plan': 'google',
  copilot: 'github',
  openrouter: 'openrouter',
  ollama: 'ollama',
};
const GROUP_ORDER = ['anthropic', 'openai', 'google', 'github', 'openrouter', 'ollama', 'custom'];
const groupOf = (id: string): string => GROUP[id] ?? 'custom';
type Env = Record<string, string | undefined>;

function keyRow(
  config: UasConfig,
  id: string,
  kind: 'api' | 'local' | 'custom',
  env: Env,
  keychain = false
): ProviderRow {
  const enabled = isProviderOn(config, id);
  const keyEnv = keyEnvName(config, id);
  const hasKey = providerKey(config, id, env) !== undefined;
  const way: Way = id === 'openrouter' ? 'key-sign-in' : kind === 'api' ? 'key' : kind;
  const credential: Credential =
    keyEnv === undefined
      ? 'not-needed'
      : hasKey
        ? loadedFromEnvFile.has(keyEnv)
          ? 'envFile'
          : 'shell'
        : keychain
          ? 'keychain'
          : 'none';
  const baseUrl = kind === 'api' ? undefined : providerEndpoint(config, id);
  const configured = (config.providers as Record<string, Record<string, unknown>>)[id];
  const name =
    typeof configured?.['name'] === 'string' ? configured['name'] : (NAMES[id] ?? (id === 'nim' ? 'UAS' : id));
  const signInToo = way === 'key-sign-in' ? `, or sign in: uas auth login ${id}` : '';
  return {
    id,
    name,
    group: groupOf(id),
    way,
    kind,
    enabled,
    locked: false,
    credential,
    ...(keyEnv !== undefined ? { keyEnv } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(kind === 'api' && enabled && credential === 'none'
      ? { note: `Needs a key: set ${keyEnv ?? ''} or add it in Settings${signInToo}` }
      : {}),
  };
}

/** Every way to add every provider (Rule 1), grouped by company. */
export async function providerRows(
  config: UasConfig,
  options: { env?: Env; signedIn?: (id: string) => Promise<boolean> } = {}
): Promise<ProviderRow[]> {
  const env = options.env ?? process.env;
  const signedIn = options.signedIn ?? (async () => false);
  const rows: ProviderRow[] = ['anthropic', 'openai', 'gemini'].map((id) => keyRow(config, id, 'api', env));
  rows.push(keyRow(config, 'openrouter', 'api', env, await signedIn('openrouter')));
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
    const isSignedIn = await signedIn(adapter.id);
    const note = locked
      ? adapter.terms !== 'allowed' || adapter.oauth === undefined
        ? adapter.termsNote
        : reason
      : enabled && !isSignedIn
        ? `Needs sign-in: uas auth login ${adapter.id}`
        : undefined;
    rows.push({
      id: adapter.id,
      name: adapter.name,
      group: groupOf(adapter.id),
      way: 'plan',
      kind: 'plan',
      enabled,
      locked,
      credential: isSignedIn ? 'login' : 'none',
      ...(note !== undefined ? { note } : {}),
    });
  }
  return rows.sort((a, b) => GROUP_ORDER.indexOf(a.group) - GROUP_ORDER.indexOf(b.group));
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
