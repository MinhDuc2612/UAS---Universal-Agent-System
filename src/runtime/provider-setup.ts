import { z } from 'zod';
import {
  loadConfig,
  readGlobalConfig,
  secureUrl,
  UasConfigSchema,
  updateGlobalConfig,
  writeEnvValue,
  type UasConfig,
} from '../infrastructure/config/index.js';
import { apiRoot } from '../intelligence/providers/openai.js';
import { defaultFetch, type FetchFn } from '../intelligence/providers/http.js';
import { providerKey } from './provider-switches.js';

const providerId = z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/, 'use lowercase letters, digits, _ and -');
const apiKey = z.string().min(1).max(16_384).optional();

export const ProviderTestInputSchema = z.object({
  providerId,
  baseUrl: secureUrl.optional(),
  apiKey,
});

export const ProviderSaveInputSchema = z.object({
  providerId,
  newProvider: z.boolean().optional(),
  name: z.string().trim().min(1).max(80).optional(),
  baseUrl: secureUrl.optional(),
  apiKey,
  models: z.array(z.string().trim().min(1).max(512).regex(/^\S+$/)).min(1).max(100),
  makeDefault: z.boolean().optional(),
});

export type ProviderTestInput = z.infer<typeof ProviderTestInputSchema>;
export type ProviderSaveInput = z.infer<typeof ProviderSaveInputSchema>;

interface SetupOptions {
  readonly configDir: string;
  readonly cwd: string;
  readonly fetch?: FetchFn;
}

const BUILT_INS = new Set(['anthropic', 'openai', 'ollama', 'gemini']);
const envName = (id: string): string => `UAS_${id.replace(/[^A-Za-z0-9]/g, '_').toUpperCase()}_API_KEY`;
const record = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined;

/** Test an OpenAI-compatible endpoint and return its catalog without persisting anything. */
export async function discoverProviderModels(
  input: ProviderTestInput,
  options: SetupOptions
): Promise<readonly string[]> {
  const config = loadConfig({ globalDir: options.configDir, cwd: options.cwd });
  const configured = record(config.providers[input.providerId]);
  const baseUrl = input.baseUrl ?? (configured?.['baseUrl'] as string | undefined);
  if (baseUrl === undefined) throw new Error('Enter the provider endpoint.');
  const key = input.apiKey ?? providerKey(config, input.providerId);
  const fetch = options.fetch ?? defaultFetch;
  const res = await fetch(`${apiRoot(secureUrl.parse(baseUrl))}/v1/models`, {
    ...(key !== undefined ? { headers: { authorization: `Bearer ${key}` } } : {}),
    signal: AbortSignal.timeout(10_000),
  });
  if (!res.ok) throw new Error(`Provider returned HTTP ${res.status}. Check the endpoint and API key.`);
  const parsed = z.object({ data: z.array(z.object({ id: z.string().min(1) })) }).safeParse(await res.json());
  if (!parsed.success) throw new Error('The response is not an OpenAI-compatible models list.');
  return [...new Set(parsed.data.data.map((m) => m.id))];
}

export interface ProviderSaveResult {
  readonly config: UasConfig;
  readonly providerId: string;
  readonly models: readonly string[];
}

/** Add curated models, create a custom provider when asked, and persist keys outside JSON. */
export function saveProviderModels(input: ProviderSaveInput, options: SetupOptions): ProviderSaveResult {
  if (BUILT_INS.has(input.providerId)) throw new Error('Built-in providers cannot be changed here.');
  const raw = readGlobalConfig(options.configDir);
  const providers = record(raw['providers']) ?? {};
  const existing = record(providers[input.providerId]);
  if (input.newProvider === true && existing !== undefined) throw new Error('That provider name already exists.');
  if (input.newProvider !== true && existing === undefined)
    throw new Error('Choose an existing provider or create a new one.');
  if (existing !== undefined && !Array.isArray(existing['models'])) {
    throw new Error('Only a provider with a curated model list can be changed here.');
  }

  const baseUrl = input.baseUrl ?? (existing?.['baseUrl'] as string | undefined);
  if (baseUrl === undefined) throw new Error('Enter the provider endpoint.');
  const currentModels = (existing?.['models'] as readonly string[] | undefined) ?? [];
  const models = [...new Set([...currentModels, ...input.models])];
  const routes = UasConfigSchema.shape.routes.parse(raw['routes'] ?? []);
  for (const model of input.models) {
    const exact = routes.find((route) => route.match === model);
    if (exact !== undefined && exact.provider !== input.providerId) {
      throw new Error(`"${model}" is already routed to "${exact.provider}".`);
    }
  }
  const routed = new Set(routes.filter((route) => route.provider === input.providerId).map((route) => route.match));
  const newRoutes = input.models
    .filter((model) => !routed.has(model))
    .map((model) => ({ match: model, provider: input.providerId }));

  const nextProvider: Record<string, unknown> = {
    ...existing,
    baseUrl: secureUrl.parse(baseUrl),
    models,
    ...(input.newProvider === true ? { enabled: true } : {}),
    ...(input.name !== undefined ? { name: input.name } : {}),
  };
  if (input.apiKey !== undefined) {
    const variable = envName(input.providerId);
    writeEnvValue(options.configDir, variable, input.apiKey);
    nextProvider['apiKeyEnv'] = variable;
    delete nextProvider['apiKey'];
  }

  const patch: Record<string, unknown> = {
    providers: { ...providers, [input.providerId]: nextProvider },
    routes: [...newRoutes, ...routes],
  };
  if (input.makeDefault === true) patch['defaultModel'] = input.models[0];
  updateGlobalConfig(options.configDir, patch);
  return {
    config: loadConfig({ globalDir: options.configDir, cwd: options.cwd }),
    providerId: input.providerId,
    models,
  };
}
