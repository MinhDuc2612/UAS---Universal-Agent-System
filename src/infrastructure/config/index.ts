/**
 * UAS — Config system (IF-001).
 *
 * Layered, local-first configuration:
 *
 *   defaults < global file < project file < environment variables
 *
 * - Global file:  `<globalDir>/config.json` (default `~/.uas/config.json`)
 * - Project file: `<cwd>/.uas/config.json` — may set only `PROJECT_KEYS`. A
 *   cloned repo must not redirect API keys, storage, or model traffic, so
 *   any other key there is ignored with a warning.
 * - Env overrides: `UAS_HOME_DIR`, `UAS_STORAGE_BACKEND`, `UAS_STORAGE_PATH`, `UAS_LOG_LEVEL`
 *
 * Security: `redactConfig` masks sensitive values so config is safe to log.
 */
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';

/** HTTPS, or HTTP only to this machine (tokens must not cross the network in clear text). */
export const secureUrl = z
  .string()
  .refine((u) => /^https:\/\//.test(u) || /^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?(\/|$)/.test(u), {
    message: 'must be https:// (or http:// to localhost)',
  });

/** A plain value, or the name of a secret in `uas secrets`. */
const mcpValue = z.union([z.string(), z.object({ secret: z.string().min(1) })]);

/** UAS server roles (SG-018); mirrors `ROLES` in security/identity.ts (config stays dependency-free). */
const ROLE_NAMES = ['viewer', 'service-account', 'developer', 'admin'] as const;

/** Paths where any change counts as high-risk (SG-023). */
const DEFAULT_HIGH_RISK_PATHS = [
  '**/auth/**',
  '**/security/**',
  '**/*.pem',
  '**/Dockerfile',
  '.github/workflows/**',
  '**/migrations/**',
  'package.json',
  'package-lock.json',
];

export const UasConfigSchema = z.object({
  homeDir: z.string().default('~/.uas'),
  storage: z
    .object({
      backend: z.enum(['sqlite', 'memory']).default('sqlite'),
      path: z.string().optional(),
    })
    .default({ backend: 'sqlite' }),
  logLevel: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Provider-specific settings (opaque to core; validated by adapters). */
  providers: z.record(z.string(), z.unknown()).default({}),
  /** Model for runs that name none. Unset → such a run fails with a clear message. */
  defaultModel: z.string().optional(),
  /**
   * Extra model routes, checked before the built-in ones. `match` is a model
   * id prefix, or `/regex/`. `fallback` is the only way a failed call moves to
   * another provider — nothing falls back unless it is listed here.
   */
  routes: z
    .array(
      z.object({
        match: z.string().min(1),
        provider: z.string().min(1),
        fallback: z.array(z.object({ provider: z.string().min(1), model: z.string().min(1) })).optional(),
      })
    )
    .default([]),
  /** Model prices, USD per 1M tokens (cost tracking + budgets). Unpriced models cost 0. */
  prices: z
    .record(
      z.string(),
      z.object({ inputPerMTokens: z.number().nonnegative(), outputPerMTokens: z.number().nonnegative() })
    )
    .default({}),
  /**
   * DLP action per category for model calls that leave the machine (SG-011).
   * Runtime default: block `secret` + `ssn`, all others `allow` (redaction
   * silently changes code the model edits). Example: `{ "email": "redact" }`.
   */
  dlp: z
    .partialRecord(
      z.enum(['secret', 'email', 'phone', 'ssn', 'address', 'health', 'name']),
      z.enum(['redact', 'block', 'allow'])
    )
    .default({}),
  /**
   * Inherited ECC content (SE-001–SE-007): a local ECC checkout to import
   * agents, commands, skills, rules, hooks, workflows and contexts from.
   */
  ecc: z
    .object({
      root: z.string().optional(),
      /** Run ECC hook commands on runtime events (SE-005). Off by default: they are shell commands. */
      hooks: z.boolean().default(false),
      /** ECC hook profile (`ECC_HOOK_PROFILE`). Default: the one in ECC's plugin manifest (`standard`). */
      hookProfile: z.enum(['minimal', 'standard', 'strict']).optional(),
      /** Use content whose license needs approval (EC-005). */
      licenseApproved: z.boolean().default(false),
      /** Capability ids you read and allow although the EC-006 scan flagged them (e.g. `ecc/skill/tdd-workflow`). */
      reviewed: z.array(z.string()).default([]),
    })
    .default({ hooks: false, licenseApproved: false, reviewed: [] }),
  /**
   * EC-012: public keys (PEM) of capability publishers you trust. With one or
   * more keys, a source or plugin without a good signature is in quarantine
   * until you run `uas capability approve`.
   */
  capabilities: z.object({ trustedKeys: z.array(z.string()).default([]) }).default({ trustedKeys: [] }),
  /**
   * MCP servers whose tools every run gets (`uas mcp add`). User config only:
   * a project folder may not start programs. A value `{ "secret": "<name>" }`
   * is read from `uas secrets` when the server starts.
   */
  mcp: z
    .object({
      servers: z
        .record(
          z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]{0,47}$/),
          z.union([
            z.object({
              command: z.string().min(1),
              args: z.array(z.string()).default([]),
              env: z.record(z.string(), mcpValue).default({}),
              enabled: z.boolean().default(true),
            }),
            z.object({
              url: secureUrl,
              headers: z.record(z.string(), mcpValue).default({}),
              enabled: z.boolean().default(true),
            }),
          ])
        )
        .default({}),
    })
    .default({ servers: {} }),
  /** Plugins (IP-011). Nothing loads unless its id is listed: a plugin is code that runs inside UAS. */
  plugins: z
    .object({
      enabled: z.array(z.string()).default([]),
      /** Extra plugin directories, after `<homeDir>/plugins`. */
      dirs: z.array(z.string()).default([]),
    })
    .default({ enabled: [], dirs: [] }),
  /** Low-end hardware mode (IN-019): detect it, force it on, or turn it off. */
  lowEnd: z.enum(['auto', 'on', 'off']).default('auto'),
  /**
   * IN-015: subscription plans signed in with OAuth (custom adapters). Built-in
   * plans (claude, chatgpt, gemini-plan, copilot) need no entry and stay
   * disabled until their terms gate opens. User config only.
   */
  subscriptions: z
    .record(
      z.string().regex(/^[a-z0-9][a-z0-9_-]{0,63}$/),
      z.object({
        name: z.string().optional(),
        /** Wire format of `baseUrl`. */
        api: z.enum(['openai', 'anthropic']).default('openai'),
        baseUrl: secureUrl,
        method: z.enum(['device-code', 'oauth-pkce']),
        clientId: z.string().min(1),
        tokenUrl: secureUrl,
        authorizeUrl: secureUrl.optional(),
        deviceUrl: secureUrl.optional(),
        revokeUrl: secureUrl.optional(),
        scopes: z.array(z.string()).default([]),
        /** Set "allowed" only after confirming the provider's terms allow this app. */
        terms: z.enum(['allowed', 'unconfirmed', 'forbidden']).default('unconfirmed'),
        quota: z
          .object({
            requests: z.number().int().positive().optional(),
            tokens: z.number().int().positive().optional(),
            windowHours: z.number().positive().default(5),
          })
          .default({ windowHours: 5 }),
      })
    )
    .default({}),
  /** IF-007: active environment profile; `config.<profile>.json` layers over `config.json`. Env: UAS_PROFILE. */
  profile: z
    .string()
    .regex(/^[a-z0-9][a-z0-9_-]{0,31}$/)
    .optional(),
  /** IF-011 server mode: SSO (SG-018) and the org new SSO users join. Client secret: $UAS_OIDC_CLIENT_SECRET. */
  server: z
    .object({
      orgId: z.string().optional(),
      oidc: z
        .object({
          issuer: secureUrl,
          clientId: z.string().min(1),
          redirectUri: z.string().url(),
          scopes: z.array(z.string()).optional(),
          roleClaim: z.string().optional(),
          roleMap: z.record(z.string(), z.enum(ROLE_NAMES)).optional(),
          defaultRole: z.enum(ROLE_NAMES).optional(),
        })
        .optional(),
      saml: z
        .object({
          entryPoint: secureUrl,
          idpCert: z.union([z.string().min(1), z.array(z.string().min(1)).min(1)]),
          idpIssuer: z.string().optional(),
          issuer: z.string().min(1),
          callbackUrl: secureUrl,
          roleAttribute: z.string().optional(),
          roleMap: z.record(z.string(), z.enum(ROLE_NAMES)).optional(),
          defaultRole: z.enum(ROLE_NAMES).optional(),
          wantAssertionsSigned: z.boolean().optional(),
          wantAuthnResponseSigned: z.boolean().optional(),
        })
        .optional(),
      /** IF-014: engines the server starts, one per org, each on its own GPU(s). */
      engines: z
        .array(
          z.object({
            orgId: z.string().min(1),
            gpus: z.array(z.string().regex(/^(\d+|(GPU|MIG)-[\w/-]+)$/, 'use an index or a UUID from `nvidia-smi -L`')),
            port: z.number().int().min(1).max(65535),
            command: z
              .string()
              .min(1)
              // The GPU pin and the stop signal reach the `docker` command, not the container.
              .refine(
                (c) => !/(^|\/)(docker|podman|nerdctl)$/.test(c),
                'start the engine program itself, not a container'
              )
              .optional(),
            args: z.array(z.string()).optional(),
            modelsDir: z.string().min(1).optional(),
            env: z.record(z.string(), z.string()).optional(),
          })
        )
        .superRefine((engines, ctx) => {
          const seen = new Set<string>();
          for (const e of engines) {
            for (const use of [`org ${e.orgId}`, `port ${e.port}`, ...e.gpus.map((g) => `GPU ${g}`)]) {
              if (seen.has(use)) ctx.addIssue({ code: 'custom', message: `${use} is used twice` });
              seen.add(use);
            }
          }
          if (
            engines.some((e) => e.gpus.some((g) => /^\d/.test(g))) &&
            engines.some((e) => e.gpus.some((g) => /^\D/.test(g)))
          ) {
            ctx.addIssue({
              code: 'custom',
              message: 'use GPU numbers or UUIDs, not both: they can name the same card',
            });
          }
        })
        .optional(),
    })
    .default({}),
  /** SG-017: where the org policy bundle comes from and the key it must be signed with (PEM). */
  orgPolicy: z.object({ url: z.string().optional(), publicKey: z.string().optional() }).default({}),
  /** SG-015: where security alerts go. */
  alerts: z
    .object({
      channels: z
        .array(
          z.object({
            type: z.enum(['stderr', 'file', 'webhook']),
            path: z.string().optional(),
            url: secureUrl.optional(),
          })
        )
        .default([{ type: 'stderr' }]),
    })
    .default({ channels: [{ type: 'stderr' }] }),
  /** IF-013: SIEM / security-log export targets. `events` = action prefixes to send (default: all). */
  siem: z
    .array(
      z.object({
        format: z.enum(['json', 'cef', 'syslog']),
        transport: z.enum(['file', 'udp', 'tcp', 'http']),
        path: z.string().optional(),
        host: z.string().optional(),
        port: z.number().int().min(1).max(65535).optional(),
        url: secureUrl.optional(),
        events: z.array(z.string()).optional(),
      })
    )
    .default([]),
  /** IN-018: share model responses inside a tenant, by role (off by default). */
  cache: z
    .object({ team: z.boolean().default(false), ttlSeconds: z.number().int().positive().default(3600) })
    .default({ team: false, ttlSeconds: 3600 }),
  /** SG-007: keep traces, sessions, audit entries, and artifacts this many days (absent = forever). */
  retention: z
    .object({
      traceDays: z.number().int().positive().optional(),
      sessionDays: z.number().int().positive().optional(),
      auditDays: z.number().int().positive().optional(),
      artifactDays: z.number().int().positive().optional(),
    })
    .default({}),
  /** SG-023: second-model review of high-risk changes. */
  review: z
    .object({
      /** Reviewer models; the first one that differs from the generating model is used. */
      models: z.array(z.string()).default([]),
      /** A diff with more changed lines than this is high-risk. */
      maxLines: z.number().int().positive().default(400),
      /** Paths that make any change high-risk (globs). */
      paths: z.array(z.string()).default(DEFAULT_HIGH_RISK_PATHS),
    })
    .default({ models: [], maxLines: 400, paths: DEFAULT_HIGH_RISK_PATHS }),
  /** IF-012: the Ed25519 public key (PEM) offline update files must be signed with. */
  updates: z.object({ publicKey: z.string().optional() }).default({}),
  /** SG-013: may `confidential` files go to a cloud model? (`secret` never may.) */
  classification: z.object({ confidentialToCloud: z.boolean().default(false) }).default({ confidentialToCloud: false }),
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

/** Keys that would change an object's prototype instead of setting a value. */
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

function deepMerge(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (UNSAFE_KEYS.has(key)) continue;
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

/** The raw global file, before project/session/environment layers. */
export function readGlobalConfig(globalDir: string): Record<string, unknown> {
  return readJsonFile(join(globalDir, 'config.json')) ?? {};
}

/** Read `NAME=value` pairs without letting the file override the shell. */
function readEnvFile(path: string): Record<string, string> {
  let raw: string;
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    return {};
  }
  const out: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const match = line.match(/^\s*(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)=(.*)$/);
    if (match === null) continue;
    let value = match[2]!.trim();
    if (value.startsWith('"')) {
      try {
        value = JSON.parse(value) as string;
      } catch {
        // Keep the literal value; the config's consumer validates what it needs.
      }
    } else if (value.startsWith("'") && value.endsWith("'")) {
      value = value.slice(1, -1);
    }
    out[match[1]!] = value;
  }
  return out;
}

/** Set one provider key in `<globalDir>/.env`, preserving every other line. */
export function writeEnvValue(globalDir: string, name: string, value: string): void {
  if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name)) throw new ConfigError(`Invalid environment variable name: ${name}`);
  const path = join(globalDir, '.env');
  let raw = '';
  try {
    raw = readFileSync(path, 'utf8');
  } catch {
    // A new file is fine.
  }
  const entry = `${name}=${JSON.stringify(value)}`;
  const lines = raw === '' ? [] : raw.split(/\r?\n/);
  let replaced = false;
  const next = lines.map((line) => {
    if (!new RegExp(`^\\s*(?:export\\s+)?${name}=`).test(line)) return line;
    replaced = true;
    return entry;
  });
  if (!replaced) {
    while (next.at(-1) === '') next.pop();
    next.push(entry);
  }
  mkdirSync(globalDir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${next.join('\n')}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}

/** Keys a project's own `.uas/config.json` may set (see file header). */
export const PROJECT_KEYS: ReadonlySet<string> = new Set(['logLevel']);

function projectLayer(path: string): Record<string, unknown> {
  const raw = readJsonFile(path) ?? {};
  const ignored = Object.keys(raw).filter((key) => !PROJECT_KEYS.has(key));
  if (ignored.length > 0) {
    process.emitWarning(
      `Ignoring ${ignored.join(', ')} in ${path}: a project may only set ${[...PROJECT_KEYS].join(', ')}. ` +
        'Put the rest in ~/.uas/config.json.',
      'UasConfigWarning'
    );
  }
  return Object.fromEntries(Object.entries(raw).filter(([key]) => PROJECT_KEYS.has(key)));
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
  const globalDir = options.globalDir ?? join(homedir(), '.uas');
  const env = { ...readEnvFile(join(globalDir, '.env')), ...(options.env ?? process.env) };

  const global = readJsonFile(join(globalDir, 'config.json')) ?? {};
  // IF-007 env profiles: UAS_PROFILE (or "profile" in config.json) adds config.<profile>.json.
  const profile = env.UAS_PROFILE ?? (typeof global['profile'] === 'string' ? global['profile'] : undefined);
  if (profile !== undefined && !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(profile)) {
    throw new ConfigError(`Invalid profile "${profile}": use lowercase letters, digits, _ and -`);
  }
  const layers: Array<Record<string, unknown>> = [
    {},
    global,
    ...(profile !== undefined ? [{ ...(readJsonFile(join(globalDir, `config.${profile}.json`)) ?? {}), profile }] : []),
    projectLayer(join(cwd, '.uas', 'config.json')),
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

  // Provider secrets live in `.env`; only their variable names live in JSON.
  const configuredProviders = merged['providers'];
  if (isPlainObject(configuredProviders)) {
    for (const provider of Object.values(configuredProviders)) {
      if (!isPlainObject(provider)) continue;
      const variable = provider['apiKeyEnv'];
      if (typeof variable === 'string' && env[variable] !== undefined) provider['apiKey'] = env[variable];
    }
  }

  const result = UasConfigSchema.safeParse(merged);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid UAS config: ${issues}`);
  }
  return result.data;
}

/**
 * Set top-level keys in the global config file (`<globalDir>/config.json`),
 * keeping every other key (API keys included). An `undefined` value removes
 * the key. The result must pass the schema; the write is atomic and 0600.
 * Used by the dashboard's routing editor (CC-005); the running server keeps
 * its loaded config until restart.
 */
export function updateGlobalConfig(globalDir: string, patch: Record<string, unknown>): void {
  const path = join(globalDir, 'config.json');
  const next: Record<string, unknown> = { ...(readJsonFile(path) ?? {}) };
  for (const [key, value] of Object.entries(patch)) {
    if (UNSAFE_KEYS.has(key)) continue;
    if (value === undefined) delete next[key];
    else next[key] = value;
  }
  const result = UasConfigSchema.safeParse(next);
  if (!result.success) {
    const issues = result.error.issues.map((i) => `${i.path.join('.')}: ${i.message}`).join('; ');
    throw new ConfigError(`Invalid UAS config: ${issues}`);
  }
  mkdirSync(globalDir, { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { mode: 0o600 });
  renameSync(tmp, path);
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
