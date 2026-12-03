/**
 * UAS — Config system (IF-001).
 *
 * Layered, local-first configuration:
 *
 *   defaults < global file < project file < environment variables
 *
 * - Global file:  `<globalDir>/config.json` (default `~/.uas/config.json`)
 * - Project file: `<cwd>/.uas/config.json`
 * - Env overrides: `UAS_HOME_DIR`, `UAS_STORAGE_BACKEND`, `UAS_STORAGE_PATH`, `UAS_LOG_LEVEL`
 *
 * Security: `redactConfig` masks sensitive values so config is safe to log.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

export const UasConfigSchema = z.object({
  homeDir: z.string().default('~/.uas'),
  storage: z
    .object({
      backend: z.enum(['sqlite', 'memory']),
      path: z.string().optional(),
    })
    .default({ backend: 'sqlite' }),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Provider-specific settings (opaque to core; validated by adapters). */
  providers: z.record(z.string(), z.unknown()).default({}),
});

export type UasConfig = z.infer<typeof UasConfigSchema>;

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const existing = out[key];
    out[key] = isPlainObject(existing) && isPlainObject(value) ? deepMerge(existing, value) : value;
  }
  return out;
}

/** Read a JSON config file. Absent file → undefined; invalid JSON → ConfigError. */
function readJsonFile(path: string): Record<string, unknown> | undefined {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return isPlainObject(parsed) ? parsed : {};
  } catch (err) {
    throw new ConfigError(`Invalid JSON in config file: ${path} (${String(err)})`);
  }
}

export interface LoadConfigOptions {
  /** Project directory. Defaults to `process.cwd()`. */
  cwd?: string;
  /** Environment to read overrides from. Defaults to `process.env`. */
  env?: Record<string, string | undefined>;
  /** Global config directory. Defaults to `~/.uas`. */
  globalDir?: string;
  /** Session-level (per-run) config. Merged above project, below env. */
  session?: Partial<UasConfig>;
}

/** Load layered config: defaults < global file < project file < session < env. */
export function loadConfig(options: LoadConfigOptions = {}): UasConfig {
  const cwd = options.cwd ?? process.cwd();
  const env = options.env ?? process.env;
  const globalDir = options.globalDir ?? join(homedir(), '.uas');

  const layers: Array<Record<string, unknown>> = [
    {},
    readJsonFile(join(globalDir, 'config.json')) ?? {},
    readJsonFile(join(cwd, '.uas', 'config.json')) ?? {},
    (options.session ?? {}) as Record<string, unknown>,
  ];

  // Environment overrides (explicit, typed mapping — no wildcard expansion).
  const envLayer: Record<string, unknown> = {};
  if (env.UAS_HOME_DIR !== undefined) envLayer.homeDir = env.UAS_HOME_DIR;
  if (env.UAS_LOG_LEVEL !== undefined) envLayer.logLevel = env.UAS_LOG_LEVEL;
  if (env.UAS_STORAGE_BACKEND !== undefined || env.UAS_STORAGE_PATH !== undefined) {
    envLayer.storage = {
      ...(env.UAS_STORAGE_BACKEND !== undefined ? { backend: env.UAS_STORAGE_BACKEND } : {}),
      ...(env.UAS_STORAGE_PATH !== undefined ? { path: env.UAS_STORAGE_PATH } : {}),
    };
  }
  layers.push(envLayer);

  let merged: Record<string, unknown> = {};
  for (const layer of layers) merged = deepMerge(merged, layer);

  const result = UasConfigSchema.safeParse(merged);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid UAS config: ${issues}`);
  }
  return result.data;
}

const SENSITIVE_KEY = /(key|token|secret|password|credential)/i;

function redactValue(value: unknown, depth: number): unknown {
  if (depth > 8) return '***';
  if (Array.isArray(value)) return value.map((v) => redactValue(v, depth + 1));
  if (isPlainObject(value)) {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = SENSITIVE_KEY.test(k) ? '***' : redactValue(v, depth + 1);
    }
    return out;
  }
  return value;
}

/** JSON string of the config with sensitive values masked (safe for logs). */
export function redactConfig(config: UasConfig): string {
  return JSON.stringify(redactValue(config as unknown as Record<string, unknown>, 0));
}
