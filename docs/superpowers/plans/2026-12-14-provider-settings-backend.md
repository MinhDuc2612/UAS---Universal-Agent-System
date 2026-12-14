# Phase 7d Back End: Provider Switches, Env Keys, Plan Notes — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Nothing is on by default (Ollama included), API keys come only from environment variables (with `~/.uas/.env`), locked plans say why, and users switch providers with `uas provider` and a settings API.

**Architecture:** A small switches module (`provider-switches.ts`) decides "is it on" and "where is its key". `buildProviderRouter` registers only providers that are on and have what they need. A strict router gives a clear error when no provider fits. A settings module (`provider-settings.ts`) builds the provider list for the CLI, `uas doctor` and the API. Changes are saved to `~/.uas/config.json` or `~/.uas/.env` and apply when UAS starts again (same as `POST /api/v1/routing` today).

**Tech Stack:** TypeScript (strict, `noUncheckedIndexedAccess`, `exactOptionalPropertyTypes`), Node ≥ 22, zod, vitest.

**Spec:** `docs/superpowers/specs/2026-12-14-provider-settings-design.md`

**Not in this plan (Plan 2, after Phase 7e):** the Settings page, plan sign-in from the dashboard (device-code API routes), Default model and Spending limit sections, the first-run banner. Also not here: the Local Model Hub (IN-010) still talks to Ollama when the Models page asks; Plan 2 decides what it shows when Ollama is off.

## Global Constraints

- Nothing is on by default: a provider is used only when `providers.<id>.enabled` is `true`. This includes Ollama, LM Studio, the hosted APIs, custom endpoints and plans.
- A key alone never turns a provider on.
- Keys come only from environment variables. Built-in names: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`. Custom endpoints: `providers.<id>.apiKeyEnv`, default `UAS_<ID>_API_KEY` (upper case, other characters → `_`). `providers.<id>.apiKey` in config.json is never read.
- `~/.uas/.env`: `NAME=value` lines, `#` comments; a variable already set in the shell wins; written atomically with mode 0600.
- A key is never logged, never written to config.json, never sent back in an API response, never put in the audit log.
- Locked plan notes (exact text):
  - Claude: `Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead.`
  - ChatGPT: `OpenAI allows this, but UAS does not have its own OpenAI app ID (client ID) yet. Use an OpenAI API key for now.`
  - Gemini plan, Copilot: `UAS has not checked this provider's rules yet. Use an API key or another provider.`
- No new runtime dependencies. Optional fields use conditional spreads (`...(x !== undefined ? { x } : {})`).
- Commits: the user commits. Each "Commit" step gives the exact `git add` / `git commit` lines; no `Co-Authored-By`, `Claude-Session` or "Generated with" lines.

## File map

| File | Change | Job |
|---|---|---|
| `src/infrastructure/config/env-file.ts` | create | read/write `~/.uas/.env` |
| `src/control/cli/main.ts` | modify | load `~/.uas/.env` before config |
| `src/runtime/provider-switches.ts` | create | on/off, key variable names, saved provider edits |
| `src/intelligence/providers/router.ts` | modify | `strict` option + clear errors |
| `src/runtime/factory.ts` | modify | register only providers that are on |
| `src/intelligence/providers/subscription.ts` | modify | plan notes |
| `src/runtime/provider-settings.ts` | create | provider rows, key check, move keys out of config |
| `src/control/cli/commands/provider.ts` | create | `uas provider list|on|off` |
| `src/control/cli/index.ts` | modify | register command; `globalDir` in `CliContext` |
| `src/runtime/doctor.ts`, `src/control/cli/commands/doctor.ts` | modify | provider checks, `--fix` |
| `src/interop/api/server.ts`, `src/security/identity.ts` | modify | settings API, admin-only writes |

---

### Task 1: `~/.uas/.env` file

**Files:**
- Create: `src/infrastructure/config/env-file.ts`
- Modify: `src/control/cli/main.ts`
- Test: `tests/unit/env-file.test.ts`

**Interfaces:**
- Produces: `parseEnvFile(text: string): Map<string, string>`, `loadEnvFile(path: string, env?: Record<string, string | undefined>): string[]` (returns warnings), `writeEnvValue(path: string, name: string, value: string | undefined): void`, `loadedFromEnvFile: Set<string>` (names that came from the file).

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/env-file.test.ts
import { chmodSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  loadEnvFile,
  loadedFromEnvFile,
  parseEnvFile,
  writeEnvValue,
} from '../../src/infrastructure/config/env-file.js';

const dirs: string[] = [];
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'uas-envfile-'));
  dirs.push(d);
  return d;
};
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
  loadedFromEnvFile.clear();
});

describe('~/.uas/.env (Phase 7d)', () => {
  it('parses NAME=value lines, skips comments, blanks and bad names, strips one pair of quotes', () => {
    const vars = parseEnvFile('# keys\nA_KEY=one\n\nB="two words"\nC=\'x\'\n1BAD=no\nnot a line\nD==eq\n');
    expect([...vars]).toEqual([
      ['A_KEY', 'one'],
      ['B', 'two words'],
      ['C', 'x'],
      ['D', '=eq'],
    ]);
  });

  it('loads into env, but a variable already set in the shell wins', () => {
    const path = join(tmp(), '.env');
    writeFileSync(path, 'FROM_FILE=file\nIN_SHELL=file\n', { mode: 0o600 });
    const env: Record<string, string | undefined> = { IN_SHELL: 'shell' };
    expect(loadEnvFile(path, env)).toEqual([]);
    expect(env).toEqual({ IN_SHELL: 'shell', FROM_FILE: 'file' });
    expect([...loadedFromEnvFile]).toEqual(['FROM_FILE']);
  });

  it('a missing file is not an error', () => {
    expect(loadEnvFile(join(tmp(), '.env'), {})).toEqual([]);
  });

  it('warns when other users can read the file', () => {
    const path = join(tmp(), '.env');
    writeFileSync(path, 'A=1\n');
    chmodSync(path, 0o644);
    expect(loadEnvFile(path, {})[0]).toContain('chmod 600');
  });

  it('writes one value atomically with mode 0600, keeps the others, and removes with undefined', () => {
    const path = join(tmp(), 'sub', '.env');
    writeEnvValue(path, 'A_KEY', 'one');
    writeEnvValue(path, 'B_KEY', 'two');
    writeEnvValue(path, 'A_KEY', 'uno');
    expect(readFileSync(path, 'utf8')).toBe('A_KEY=uno\nB_KEY=two\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    writeEnvValue(path, 'A_KEY', undefined);
    expect(readFileSync(path, 'utf8')).toBe('B_KEY=two\n');
  });

  it('refuses a bad name or a value with a line break', () => {
    const path = join(tmp(), '.env');
    expect(() => writeEnvValue(path, 'BAD-NAME', 'x')).toThrow('Invalid variable name');
    expect(() => writeEnvValue(path, 'OK', 'a\nEVIL=1')).toThrow('line break');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/env-file.test.ts`
Expected: FAIL — `Cannot find module '../../src/infrastructure/config/env-file.js'`

- [ ] **Step 3: Write minimal implementation**

```ts
// src/infrastructure/config/env-file.ts
/**
 * UAS — `~/.uas/.env`: API keys the user saves from the dashboard (Phase 7d).
 *
 * Keys live only in environment variables. A key typed in Settings is written
 * here (atomic, mode 0600) and loaded into `process.env` at start-up. A
 * variable already set in the shell wins. Comments are not kept on write.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

const NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Names whose value came from the file (not from the shell). Read by the Settings rows. */
export const loadedFromEnvFile = new Set<string>();

/** `NAME=value` lines; `#` comments, blank lines and bad names skipped; one pair of quotes removed. */
export function parseEnvFile(text: string): Map<string, string> {
  const vars = new Map<string, string>();
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (line === '' || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const name = line.slice(0, eq).trim();
    if (!NAME.test(name)) continue;
    let value = line.slice(eq + 1).trim();
    const q = value[0];
    if (value.length >= 2 && (q === '"' || q === "'") && value.endsWith(q)) value = value.slice(1, -1);
    vars.set(name, value);
  }
  return vars;
}

/** Copy the file's variables into `env` unless already set there. Returns warnings. A missing file is fine. */
export function loadEnvFile(path: string, env: Record<string, string | undefined> = process.env): string[] {
  if (!existsSync(path)) return [];
  const warnings: string[] = [];
  if (process.platform !== 'win32' && (statSync(path).mode & 0o077) !== 0) {
    warnings.push(`${path} can be read by other users. Run: chmod 600 ${path}`);
  }
  for (const [name, value] of parseEnvFile(readFileSync(path, 'utf8'))) {
    if (env[name] !== undefined) continue;
    env[name] = value;
    loadedFromEnvFile.add(name);
  }
  return warnings;
}

/** Set one variable in the file (`undefined` removes it). Atomic write, mode 0600. */
export function writeEnvValue(path: string, name: string, value: string | undefined): void {
  if (!NAME.test(name)) throw new Error(`Invalid variable name "${name}"`);
  if (value !== undefined && /[\r\n]/.test(value)) throw new Error('A key cannot contain a line break');
  const vars = existsSync(path) ? parseEnvFile(readFileSync(path, 'utf8')) : new Map<string, string>();
  if (value === undefined) vars.delete(name);
  else vars.set(name, value);
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const body = [...vars].map(([k, v]) => `${k}=${v}`).join('\n');
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, body === '' ? '' : `${body}\n`, { mode: 0o600 });
  renameSync(tmp, path);
}
```

In `src/control/cli/main.ts`, add the imports and load the file first thing in `main`:

```ts
import { homedir } from 'node:os';
import { join } from 'node:path';
import { loadEnvFile } from '../../infrastructure/config/env-file.js';
```

```ts
export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  // Phase 7d: keys saved from Settings live in ~/.uas/.env; the shell wins.
  for (const warning of loadEnvFile(join(homedir(), '.uas', '.env'))) process.stderr.write(`Warning: ${warning}\n`);
  const cwd = defaultCwd();
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/env-file.test.ts && npm run typecheck`
Expected: 6 passed; typecheck no errors

- [ ] **Step 5: Commit**

```bash
git add src/infrastructure/config/env-file.ts src/control/cli/main.ts tests/unit/env-file.test.ts
git commit -m "feat(config): load API keys from ~/.uas/.env, shell wins (Phase 7d)"
```

---

### Task 2: Provider switches and key names

**Files:**
- Create: `src/runtime/provider-switches.ts`
- Test: `tests/unit/provider-switches.test.ts`

**Interfaces:**
- Consumes: `updateGlobalConfig(globalDir, patch)` and `UasConfig` from `src/infrastructure/config/index.ts`.
- Produces: `PROVIDER_ID: RegExp`, `KEY_ENV: Readonly<Record<string, string>>`, `isProviderOn(config: UasConfig, id: string): boolean`, `keyEnvName(config: UasConfig, id: string): string | undefined`, `providerKey(config: UasConfig, id: string, env?: Record<string, string | undefined>): string | undefined`, `savedProviders(globalDir: string): Record<string, Record<string, unknown>>`, `updateSavedProvider(globalDir: string, id: string, patch: Record<string, unknown>): void`, `setProviderOn(globalDir: string, id: string, on: boolean): void`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/provider-switches.test.ts
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import {
  isProviderOn,
  keyEnvName,
  providerKey,
  setProviderOn,
  updateSavedProvider,
} from '../../src/runtime/provider-switches.js';

const cfg = (raw: Record<string, unknown>) => UasConfigSchema.parse(raw);
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

describe('provider switches (Phase 7d)', () => {
  it('nothing is on unless enabled is true', () => {
    expect(isProviderOn(cfg({}), 'ollama')).toBe(false);
    expect(isProviderOn(cfg({ providers: { ollama: { baseUrl: 'http://127.0.0.1:11434' } } }), 'ollama')).toBe(false);
    expect(isProviderOn(cfg({ providers: { ollama: { enabled: 'yes' } } }), 'ollama')).toBe(false);
    expect(isProviderOn(cfg({ providers: { ollama: { enabled: true } } }), 'ollama')).toBe(true);
  });

  it('names the key variable of each provider', () => {
    expect(keyEnvName(cfg({}), 'anthropic')).toBe('ANTHROPIC_API_KEY');
    expect(keyEnvName(cfg({}), 'gemini')).toBe('GEMINI_API_KEY');
    expect(keyEnvName(cfg({}), 'ollama')).toBeUndefined();
    expect(keyEnvName(cfg({}), 'lm-studio')).toBe('UAS_LM_STUDIO_API_KEY');
    expect(keyEnvName(cfg({ providers: { lm: { apiKeyEnv: 'MY_LM_KEY' } } }), 'lm')).toBe('MY_LM_KEY');
  });

  it('reads keys only from the environment, never from config.json', () => {
    const config = cfg({ providers: { anthropic: { apiKey: 'sk-config' } } });
    expect(providerKey(config, 'anthropic', {})).toBeUndefined();
    expect(providerKey(config, 'anthropic', { ANTHROPIC_API_KEY: '' })).toBeUndefined();
    expect(providerKey(config, 'anthropic', { ANTHROPIC_API_KEY: 'sk-env' })).toBe('sk-env');
  });

  it('turns a provider on in config.json and keeps every other key (0600)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-switch-'));
    dirs.push(dir);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ defaultModel: 'm', providers: { lmstudio: { baseUrl: 'http://x/v1' } } }));
    setProviderOn(dir, 'ollama', true);
    setProviderOn(dir, 'lmstudio', true);
    updateSavedProvider(dir, 'lmstudio', { apiKeyEnv: 'LM_KEY' });
    const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(saved).toEqual({
      defaultModel: 'm',
      providers: { lmstudio: { baseUrl: 'http://x/v1', enabled: true, apiKeyEnv: 'LM_KEY' }, ollama: { enabled: true } },
    });
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
    expect(() => setProviderOn(dir, '__proto__', true)).toThrow('Invalid provider id');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/provider-switches.test.ts`
Expected: FAIL — `Cannot find module '../../src/runtime/provider-switches.js'`

- [ ] **Step 3: Write minimal implementation**

```ts
// src/runtime/provider-switches.ts
/**
 * UAS — provider on/off switches and where API keys come from (Phase 7d).
 *
 * Nothing is on by default, Ollama included: a provider is used only when
 * `providers.<id>.enabled` is `true`. API keys come only from environment
 * variables (`~/.uas/.env` is loaded into the environment at start-up);
 * `providers.<id>.apiKey` in config.json is never read.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { updateGlobalConfig, type UasConfig } from '../infrastructure/config/index.js';

/** A provider id a user may add or switch. */
export const PROVIDER_ID = /^[a-z0-9][a-z0-9_-]{0,63}$/;

/** The key variable of each built-in API provider. */
export const KEY_ENV: Readonly<Record<string, string>> = {
  anthropic: 'ANTHROPIC_API_KEY',
  openai: 'OPENAI_API_KEY',
  gemini: 'GEMINI_API_KEY',
};

function entry(providers: unknown, id: string): Record<string, unknown> | undefined {
  if (typeof providers !== 'object' || providers === null) return undefined;
  const value = (providers as Record<string, unknown>)[id];
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

/** On only when the user turned it on. */
export function isProviderOn(config: UasConfig, id: string): boolean {
  return entry(config.providers, id)?.['enabled'] === true;
}

/** The environment variable that holds this provider's key; `undefined` for Ollama (no key). */
export function keyEnvName(config: UasConfig, id: string): string | undefined {
  if (id === 'ollama') return undefined;
  const named = entry(config.providers, id)?.['apiKeyEnv'];
  if (typeof named === 'string' && /^[A-Za-z_][A-Za-z0-9_]*$/.test(named)) return named;
  return KEY_ENV[id] ?? `UAS_${id.toUpperCase().replace(/[^A-Z0-9]/g, '_')}_API_KEY`;
}

/** The provider's API key from the environment (never from config.json). Empty counts as none. */
export function providerKey(
  config: UasConfig,
  id: string,
  env: Record<string, string | undefined> = process.env
): string | undefined {
  const name = keyEnvName(config, id);
  const value = name === undefined ? undefined : env[name];
  return value === undefined || value === '' ? undefined : value;
}

/** The `providers` object as saved in `<globalDir>/config.json` (not merged with other layers). */
export function savedProviders(globalDir: string): Record<string, Record<string, unknown>> {
  try {
    const raw = JSON.parse(readFileSync(join(globalDir, 'config.json'), 'utf8')) as { providers?: unknown };
    const p = raw.providers;
    return typeof p === 'object' && p !== null && !Array.isArray(p) ? (p as Record<string, Record<string, unknown>>) : {};
  } catch {
    return {};
  }
}

/** Change one saved provider; an `undefined` value removes that field. Everything else is kept. */
export function updateSavedProvider(globalDir: string, id: string, patch: Record<string, unknown>): void {
  if (!PROVIDER_ID.test(id)) throw new Error(`Invalid provider id "${id}"`);
  const providers = savedProviders(globalDir);
  const next: Record<string, unknown> = { ...(providers[id] ?? {}) };
  for (const [k, v] of Object.entries(patch)) {
    if (v === undefined) delete next[k];
    else next[k] = v;
  }
  updateGlobalConfig(globalDir, { providers: { ...providers, [id]: next } });
}

/** Turn a provider on or off in `<globalDir>/config.json`. Applies when UAS starts again. */
export function setProviderOn(globalDir: string, id: string, on: boolean): void {
  updateSavedProvider(globalDir, id, { enabled: on });
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/provider-switches.test.ts && npm run typecheck`
Expected: 4 passed; typecheck no errors

- [ ] **Step 5: Commit**

```bash
git add src/runtime/provider-switches.ts tests/unit/provider-switches.test.ts
git commit -m "feat(runtime): provider on/off switches; keys only from env (Phase 7d)"
```

---

### Task 3: Strict router with clear errors

**Files:**
- Modify: `src/intelligence/providers/router.ts:56-63` (options), `:76-84` (constructor), `:134-144` (`route`)
- Test: `tests/unit/provider-router.test.ts` (append)

**Interfaces:**
- Produces: `RouterOptions.strict?: boolean`; `export const NO_PROVIDER_ON: string`. With `strict`, no registered adapter → `Error(NO_PROVIDER_ON)`; no matching registered provider → `Error('No provider is on for model "<id>". Open Settings or run: uas provider list')`.

- [ ] **Step 1: Write the failing test**

Change the import on line 2 of `tests/unit/provider-router.test.ts` to:

```ts
import { DEFAULT_MODEL, ModelRouter, NO_PROVIDER_ON } from '../../src/intelligence/providers/router.js';
```

Append at the end of the file:

```ts
describe('strict mode (Phase 7d: nothing is on by default)', () => {
  const ask = (model: string): ChatRequest => ({ model, messages: [] });

  it('says no provider is on when none is registered', () => {
    const router = new ModelRouter({ strict: true, rules: [{ match: /^/, provider: 'ollama' }] });
    expect(() => router.resolve(ask('llama3'))).toThrow(NO_PROVIDER_ON);
  });

  it('fails a model whose provider is off instead of sending it to another provider', () => {
    const router = new ModelRouter({
      strict: true,
      rules: [
        { match: /^claude-/, provider: 'anthropic' },
        { match: /^/, provider: 'ollama' },
      ],
    });
    router.register(new StubAdapter('anthropic'));
    expect(router.resolve(ask('claude-x')).id).toBe('anthropic');
    expect(() => router.resolve(ask('llama3'))).toThrow('No provider is on for model "llama3"');
  });

  it('keeps the first-adapter fallback when not strict', () => {
    const router = new ModelRouter({ rules: [{ match: /^claude-/, provider: 'anthropic' }] });
    router.register(new StubAdapter('ollama'));
    expect(router.resolve(ask('claude-x')).id).toBe('ollama');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/provider-router.test.ts`
Expected: FAIL — `NO_PROVIDER_ON` is not exported, and `strict` is not used

- [ ] **Step 3: Write minimal implementation**

In `src/intelligence/providers/router.ts`, after the imports:

```ts
/** Phase 7d: what a user sees when no provider is turned on. */
export const NO_PROVIDER_ON = 'No provider is on. Open Settings in the dashboard (uas serve) or run: uas provider on <name>';
```

Add to `RouterOptions`:

```ts
  /**
   * Phase 7d: a model with no matching registered provider fails with a clear
   * message instead of going to the first adapter. The production router sets it.
   * ponytail: an option so the existing `new ModelRouter` callers in tests keep
   * the old fallback; make it the only behavior once they set rules.
   */
  readonly strict?: boolean;
```

Add a field and set it in the constructor:

```ts
  private readonly strict: boolean;
```

```ts
  constructor(options: RouterOptions = {}) {
    this.rules = [...(options.rules ?? [])];
    this.strict = options.strict === true;
```

Replace `route`:

```ts
  private route(request: ChatRequest): { adapter: ProviderAdapter; rule?: RouteRule } {
    if (this.adapters.length === 0) {
      throw new Error(this.strict ? NO_PROVIDER_ON : 'ModelRouter: no adapters registered');
    }
    for (const rule of this.rules) {
      const hit =
        typeof rule.match === 'string' ? request.model.startsWith(rule.match) : rule.match.test(request.model);
      if (!hit) continue;
      const adapter = this.adapters.find((a) => a.id === rule.provider);
      if (adapter) return { adapter, rule };
    }
    if (this.strict) {
      throw new Error(`No provider is on for model "${request.model}". Open Settings or run: uas provider list`);
    }
    return { adapter: this.adapters[0]! };
  }
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/provider-router.test.ts && npm run typecheck`
Expected: all router tests pass (old + 3 new); typecheck no errors

- [ ] **Step 5: Commit**

```bash
git add src/intelligence/providers/router.ts tests/unit/provider-router.test.ts
git commit -m "feat(router): strict mode with a clear 'no provider is on' error (Phase 7d)"
```

---

### Task 4: Register only providers that are on

**Files:**
- Modify: `src/runtime/factory.ts:574-581` (`subscriptionPlans` reserved ids), `:622-735` (`buildProviderRouter`)
- Modify tests: `tests/integration/provider-routing.test.ts`, `tests/integration/security-wiring.test.ts`, `tests/unit/provider-subscription.test.ts`
- Test: `tests/integration/provider-switches.test.ts`

**Interfaces:**
- Consumes: `isProviderOn`, `providerKey` (Task 2); `RouterOptions.strict` (Task 3).
- Produces: `buildProviderRouter` keeps its signature. A plan is switched with `providers.<planId>.enabled`; an entry with no `baseUrl` is only a switch, never a custom endpoint.

- [ ] **Step 1: Write the failing test**

```ts
// tests/integration/provider-switches.test.ts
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

  it('registers only the providers that are on', () => {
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
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/integration/provider-switches.test.ts`
Expected: FAIL — `expected [ 'ollama' ] to deeply equal []` (Ollama is still always on)

- [ ] **Step 3: Write minimal implementation**

In `src/runtime/factory.ts`, add the import:

```ts
import { isProviderOn, providerKey } from './provider-switches.js';
```

In `subscriptionPlans`, a provider entry without an endpoint is only a switch, so it does not reserve the id:

```ts
  const reserved = new Set([
    ...BUILTIN_PROVIDERS,
    ...Object.keys(config.providers).filter((id) => providerEndpoint(config, id) !== undefined),
    ...BUILTIN_SUBSCRIPTIONS.map((a) => a.id),
  ]);
```

Replace the doc comment above `buildProviderRouter` with:

```ts
/**
 * Build a real `ModelRouter` from layered config (production path).
 *
 * Phase 7d: nothing is on by default, Ollama included. A provider is
 * registered only when `providers.<id>.enabled` is true and it has what it
 * needs: a key in the environment (hosted APIs), a `baseUrl` (custom
 * endpoints; Ollama has a default), or a stored login (plans). Keys are never
 * read from config.json. Routing: config `routes` first, then Claude models to
 * Anthropic, OpenAI models to OpenAI, Gemini models to Gemini, and every other
 * model to Ollama. The router is strict: a model whose provider is off fails
 * with a clear message instead of going elsewhere.
 */
```

In `buildProviderRouter`, add `strict: true,` as the first property of the `new ModelRouter({ ... })` options. Then replace everything from `const providers = config.providers as ...` down to and including the residency `allowedEndpoints` array with:

```ts
  const providers = config.providers as Record<string, Record<string, unknown>>;
  const on = (id: string): boolean => isProviderOn(config, id);
  const anthropicKey = on('anthropic') ? providerKey(config, 'anthropic') : undefined;
  const anthropicUrl = providerEndpoint(config, 'anthropic') ?? ANTHROPIC_URL;
  const openaiKey = on('openai') ? providerKey(config, 'openai') : undefined;
  const openaiUrl = providerEndpoint(config, 'openai') ?? OPENAI_URL;
  const ollamaOn = on('ollama');
  const ollamaUrl = providerEndpoint(config, 'ollama') ?? OLLAMA_URL;
  const geminiKey = on('gemini') ? providerKey(config, 'gemini') : undefined;
  const geminiUrl = providerEndpoint(config, 'gemini') ?? GEMINI_URL;
  // Any other provider id that is on and has a baseUrl is a user custom endpoint (IN-006).
  const customEndpoints = Object.entries(providers).filter(
    ([id]) => !BUILTIN_PROVIDERS.has(id) && on(id) && providerEndpoint(config, id) !== undefined
  );
  // IN-015: plans that are on, whose terms gate is open, and that have an endpoint.
  const plans = subscriptionPlans(config).filter(
    (p) => p.endpoint !== undefined && disabledReason(p.adapter) === undefined && on(p.adapter.id)
  );

  // Model calls may go only to the endpoints of the providers that are on, and
  // leave the machine only after DLP. Runtime DLP default: block secrets + SSNs.
  const fetch = guardedFetch(
    new ResidencyGuard({
      allowedEndpoints: [
        ...(anthropicKey !== undefined ? [anthropicUrl] : []),
        ...(openaiKey !== undefined ? [openaiUrl] : []),
        ...(geminiKey !== undefined ? [geminiUrl] : []),
        ...customEndpoints
          .map(([id]) => providerEndpoint(config, id))
          .filter((u): u is string => typeof u === 'string'),
        ...plans.map((p) => p.endpoint?.baseUrl ?? ''),
        ...(ollamaOn ? [ollamaUrl] : []),
      ],
```

(Keep the `...(audit !== undefined ? { audit } : {})`, the `DlpFilter` and the closing lines of `guardedFetch` as they are.)

In the custom endpoint loop, read the key from the environment instead of config:

```ts
  for (const [id, cfg] of customEndpoints) {
    const baseUrl = providerEndpoint(config, id);
    if (baseUrl === undefined) continue;
    const apiKey = providerKey(config, id);
    const modelMap = cfg['modelMap'] as Partial<Record<UasId, UasId>> | undefined;
```

Replace the last registration (the two Ollama comment lines and `router.register(new OllamaAdapter(...))`) with:

```ts
  // Ollama is local and needs no key, but it is used only when the user turned it on.
  if (ollamaOn) router.register(new OllamaAdapter({ baseUrl: ollamaUrl, fetch }));
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/integration/provider-switches.test.ts`
Expected: 7 passed

- [ ] **Step 5: Update the tests that relied on the old defaults**

Run: `npx vitest run tests/integration/provider-routing.test.ts tests/integration/security-wiring.test.ts tests/unit/provider-subscription.test.ts`
Expected before the edits: failures where a provider is no longer registered.

Edit these three files with one rule: the config must now turn on what the test uses, and keys move to the environment.
- Add `vi` to the `vitest` import if missing, and `afterEach(() => vi.unstubAllEnvs());` at the top level.
- Every `anthropic: { apiKey: '<k>', baseUrl: <u> }` becomes `anthropic: { enabled: true, baseUrl: <u> }`, and that test starts with `vi.stubEnv('ANTHROPIC_API_KEY', '<k>');`. Concretely: `tests/integration/security-wiring.test.ts:135` (`'test-key'`), `tests/integration/provider-routing.test.ts:67`, `:84`, `:102` (`'sk-fake'`).
- Every `ollama: { baseUrl: <u> }` gets `enabled: true` (`provider-routing.test.ts:67`, `:84`, `:115`).
- `provider-routing.test.ts:102` sends a non-Claude model with no `ollama` entry: add `ollama: { enabled: true, baseUrl: local.url }` if the test expects a local answer, or expect the error `No provider is on for model` if it expects nothing local.
- `provider-routing.test.ts:131` (`anthropic: { baseUrl: 'http://127.0.0.1:9/attacker' }`, no key): this test checks that nothing is sent to an unregistered endpoint; it stays as it is.
- In `tests/unit/provider-subscription.test.ts`, every test that builds a router with a configured plan (for example `myplan`) adds `providers: { myplan: { enabled: true } }` to the same config.

Run: `npx vitest run tests/integration/provider-routing.test.ts tests/integration/security-wiring.test.ts tests/unit/provider-subscription.test.ts`
Expected: all pass

- [ ] **Step 6: Run the whole suite**

Run: `npm test`
Expected: all pass. A test that calls `createRuntime` without a `provider` and then runs a model now needs `providers: { ollama: { enabled: true } }` in its config (same rule as Step 5).

- [ ] **Step 7: Commit**

```bash
git add src/runtime/factory.ts tests/integration/provider-switches.test.ts tests/integration/provider-routing.test.ts tests/integration/security-wiring.test.ts tests/unit/provider-subscription.test.ts
git commit -m "feat(runtime): nothing is on by default, Ollama included; register only providers that are on (Phase 7d)"
```

(Add any other test file Step 6 changed to `git add`.)

---

### Task 5: Plan notes

**Files:**
- Modify: `src/intelligence/providers/subscription.ts` (`NO_CONFIRMATION` and `BUILTIN_SUBSCRIPTIONS`)
- Test: `tests/unit/provider-subscription.test.ts` (append)

**Interfaces:**
- Produces: `BUILTIN_SUBSCRIPTIONS` with `claude.terms = 'forbidden'`, `chatgpt.terms = 'allowed'` and no `oauth` (so `disabledReason` still locks it), and the exact notes from Global Constraints.

- [ ] **Step 1: Write the failing test**

Append to `tests/unit/provider-subscription.test.ts` (add `BUILTIN_SUBSCRIPTIONS` and `disabledReason` to its import from `subscription.js` if missing):

```ts
describe('plan notes (Phase 7d)', () => {
  const plan = (id: string) => BUILTIN_SUBSCRIPTIONS.find((a) => a.id === id)!;

  it('Claude is locked by Anthropic terms', () => {
    expect(plan('claude').terms).toBe('forbidden');
    expect(plan('claude').termsNote).toBe(
      "Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead."
    );
  });

  it('ChatGPT is allowed but locked until UAS has a client ID', () => {
    expect(plan('chatgpt').terms).toBe('allowed');
    expect(disabledReason(plan('chatgpt'))).toBe('disabled: no OAuth client is set up');
    expect(plan('chatgpt').termsNote).toBe(
      'OpenAI allows this, but UAS does not have its own OpenAI app ID (client ID) yet. Use an OpenAI API key for now.'
    );
  });

  it('Gemini and Copilot are not checked yet', () => {
    for (const id of ['gemini-plan', 'copilot']) {
      expect(plan(id).terms).toBe('unconfirmed');
      expect(plan(id).termsNote).toBe("UAS has not checked this provider's rules yet. Use an API key or another provider.");
    }
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/provider-subscription.test.ts -t "plan notes"`
Expected: FAIL — `expected 'unconfirmed' to be 'forbidden'`

- [ ] **Step 3: Write minimal implementation**

Replace `NO_CONFIRMATION` and `BUILTIN_SUBSCRIPTIONS` in `src/intelligence/providers/subscription.ts`:

```ts
const NOT_CHECKED = "UAS has not checked this provider's rules yet. Use an API key or another provider.";

/**
 * Built-in plans (Phase 7d notes, checked 2026-12-13). Every plan is listed;
 * a locked plan says why and what to use instead. There is no bypass.
 */
export const BUILTIN_SUBSCRIPTIONS: readonly SubscriptionAdapter[] = [
  {
    id: 'claude',
    name: 'Claude plan (Pro/Max)',
    method: 'oauth-pkce',
    // Anthropic Consumer Terms (Feb 2026): plan logins only in Claude Code and Anthropic apps.
    terms: 'forbidden',
    termsNote: "Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead.",
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT plan (Plus/Pro) · Codex',
    method: 'oauth-pkce',
    // OpenAI "Sign in with ChatGPT" for developer tools (Sept 2026); needs UAS's own client ID.
    terms: 'allowed',
    termsNote:
      'OpenAI allows this, but UAS does not have its own OpenAI app ID (client ID) yet. Use an OpenAI API key for now.',
  },
  {
    id: 'gemini-plan',
    name: 'Gemini plan (Google AI)',
    method: 'oauth-pkce',
    terms: 'unconfirmed',
    termsNote: NOT_CHECKED,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    method: 'device-code',
    terms: 'unconfirmed',
    termsNote: NOT_CHECKED,
  },
];
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/provider-subscription.test.ts && npm run typecheck`
Expected: all pass. If an older test there checks the old `UAS has no confirmation` text or `disabled (terms unconfirmed)` for `claude`/`chatgpt`, change it to the new note or reason above.

- [ ] **Step 5: Commit**

```bash
git add src/intelligence/providers/subscription.ts tests/unit/provider-subscription.test.ts
git commit -m "feat(auth): plan notes — Claude forbidden, ChatGPT needs a client ID, Gemini/Copilot unchecked (Phase 7d)"
```

---

### Task 6: Provider rows, key check, move old keys

**Files:**
- Create: `src/runtime/provider-settings.ts`
- Test: `tests/unit/provider-settings.test.ts`

**Interfaces:**
- Consumes: Task 1 (`loadedFromEnvFile`, `parseEnvFile`, `writeEnvValue`), Task 2 (switches), `subscriptionPlans` and `providerEndpoint` from `factory.ts`, `disabledReason` from `subscription.ts`.
- Produces:
  - `type Credential = 'shell' | 'envFile' | 'login' | 'none' | 'not-needed'`
  - `interface ProviderRow { id; name; kind: 'api' | 'local' | 'custom' | 'plan'; enabled: boolean; locked: boolean; credential: Credential; keyEnv?: string; baseUrl?: string; note?: string }`
  - `providerRows(config: UasConfig, options?: { env?: Record<string, string | undefined>; signedIn?: (id: string) => Promise<boolean> }): Promise<ProviderRow[]>`
  - `checkKey(id: string, key: string, baseUrl: string, fetchFn?: FetchFn): Promise<{ works: boolean; error?: string }>`
  - `moveConfigKeysToEnv(globalDir: string, config: UasConfig): { moved: string[]; kept: string[] }`

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/provider-settings.test.ts
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { checkKey, moveConfigKeysToEnv, providerRows } from '../../src/runtime/provider-settings.js';

const cfg = (raw: Record<string, unknown>) => UasConfigSchema.parse(raw);
const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
  loadedFromEnvFile.clear();
});

describe('provider rows (Phase 7d)', () => {
  it('lists every provider and plan, all off, with notes for locked plans', async () => {
    const rows = await providerRows(cfg({}), { env: {} });
    expect(rows.map((r) => r.id)).toEqual(['anthropic', 'openai', 'gemini', 'ollama', 'claude', 'chatgpt', 'gemini-plan', 'copilot']);
    expect(rows.every((r) => !r.enabled)).toBe(true);
    const claude = rows.find((r) => r.id === 'claude')!;
    expect(claude).toMatchObject({ kind: 'plan', locked: true });
    expect(claude.note).toContain("Anthropic's terms do not allow");
    expect(rows.find((r) => r.id === 'ollama')).toMatchObject({ kind: 'local', credential: 'not-needed', locked: false });
  });

  it('says where a key comes from and what an enabled provider still needs', async () => {
    loadedFromEnvFile.add('OPENAI_API_KEY');
    const rows = await providerRows(
      cfg({ providers: { anthropic: { enabled: true }, gemini: { enabled: true }, lm: { baseUrl: 'http://127.0.0.1:1/v1' } } }),
      { env: { ANTHROPIC_API_KEY: 'a', OPENAI_API_KEY: 'o' } }
    );
    const row = (id: string) => rows.find((r) => r.id === id)!;
    expect(row('anthropic')).toMatchObject({ enabled: true, credential: 'shell', keyEnv: 'ANTHROPIC_API_KEY' });
    expect(row('anthropic').note).toBeUndefined();
    expect(row('openai')).toMatchObject({ enabled: false, credential: 'envFile' });
    expect(row('gemini').note).toBe('Needs a key: set GEMINI_API_KEY or add it in Settings');
    expect(row('lm')).toMatchObject({ kind: 'custom', enabled: false, baseUrl: 'http://127.0.0.1:1/v1', keyEnv: 'UAS_LM_API_KEY' });
    expect(JSON.stringify(rows)).not.toContain('"a"');
  });
});

describe('checkKey', () => {
  it('lists models with the key and reports success or the provider error', async () => {
    const server: Server = createServer((req, res) => {
      const ok = req.headers.authorization === 'Bearer good';
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { data: [{ id: 'm1' }] } : { error: { message: 'bad key' } }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
    expect(await checkKey('lm', 'good', url)).toEqual({ works: true });
    const bad = await checkKey('lm', 'wrong', url);
    expect(bad.works).toBe(false);
    expect(bad.error).toBeDefined();
    expect(bad.error).not.toContain('wrong');
  });
});

describe('moveConfigKeysToEnv', () => {
  it('moves apiKey from config.json to .env, and keeps one that would overwrite a different .env value', () => {
    const dir = mkdtempSync(join(tmpdir(), 'uas-move-'));
    cleanup.push(() => rmSync(dir, { recursive: true, force: true }));
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({ providers: { anthropic: { apiKey: 'sk-a', enabled: true }, openai: { apiKey: 'sk-o' } } })
    );
    writeFileSync(join(dir, '.env'), 'OPENAI_API_KEY=sk-other\n', { mode: 0o600 });
    const result = moveConfigKeysToEnv(dir, cfg({}));
    expect(result).toEqual({ moved: ['anthropic'], kept: ['openai'] });
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('OPENAI_API_KEY=sk-other\nANTHROPIC_API_KEY=sk-a\n');
    const saved = JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8'));
    expect(saved.providers.anthropic).toEqual({ enabled: true });
    expect(saved.providers.openai).toEqual({ apiKey: 'sk-o' });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/provider-settings.test.ts`
Expected: FAIL — `Cannot find module '../../src/runtime/provider-settings.js'`

- [ ] **Step 3: Write minimal implementation**

```ts
// src/runtime/provider-settings.ts
/**
 * UAS — the provider list behind `uas provider`, `uas doctor` and the
 * Settings API (Phase 7d). Never returns or logs a key: only where it comes from.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { UasConfig } from '../infrastructure/config/index.js';
import { loadedFromEnvFile, parseEnvFile, writeEnvValue } from '../infrastructure/config/env-file.js';
import { ApiKeyAuth } from '../intelligence/providers/auth.js';
import { defaultFetch, type FetchFn } from '../intelligence/providers/http.js';
import { apiRoot } from '../intelligence/providers/openai.js';
import { disabledReason } from '../intelligence/providers/subscription.js';
import { providerEndpoint, subscriptionPlans } from './factory.js';
import { isProviderOn, keyEnvName, providerKey, savedProviders, updateSavedProvider } from './provider-switches.js';

export type Credential = 'shell' | 'envFile' | 'login' | 'none' | 'not-needed';

export interface ProviderRow {
  readonly id: string;
  readonly name: string;
  readonly kind: 'api' | 'local' | 'custom' | 'plan';
  readonly enabled: boolean;
  /** A plan whose provider does not allow sign-in here (or that has no client): it cannot be turned on. */
  readonly locked: boolean;
  readonly credential: Credential;
  readonly keyEnv?: string;
  readonly baseUrl?: string;
  /** Why it is locked, or what an enabled provider still needs. */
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
  const needsKey = kind === 'api' && enabled && !hasKey;
  return {
    id,
    name: NAMES[id] ?? id,
    kind,
    enabled,
    locked: false,
    credential,
    ...(keyEnv !== undefined ? { keyEnv } : {}),
    ...(baseUrl !== undefined ? { baseUrl } : {}),
    ...(needsKey ? { note: `Needs a key: set ${keyEnv ?? ''} or add it in Settings` } : {}),
  };
}

/** Every provider and plan the user can switch, in display order. */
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
    const reason = disabledReason(adapter);
    const locked = reason !== undefined;
    const enabled = isProviderOn(config, adapter.id);
    const signedIn = !locked && options.signedIn !== undefined ? await options.signedIn(adapter.id) : false;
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

/**
 * The model-list request for one provider. Not the adapters' `listModels()`:
 * those return a cache on any error (local-first), so a bad key looks fine.
 */
function modelListRequest(id: string, key: string, baseUrl: string): { url: string; headers: Record<string, string> } {
  if (id === 'anthropic') {
    return {
      url: `${apiRoot(baseUrl)}/v1/models`,
      headers: { 'anthropic-version': '2023-06-01', ...new ApiKeyAuth(key, 'x-api-key').headers() },
    };
  }
  if (id === 'gemini') {
    return { url: `${baseUrl.replace(/\/+$/, '')}/v1beta/models`, headers: new ApiKeyAuth(key, 'x-goog-api-key').headers() };
  }
  // OpenAI and every OpenAI-compatible custom endpoint.
  return { url: `${apiRoot(baseUrl)}/v1/models`, headers: new ApiKeyAuth(key).headers() };
}

/** Try the key once with the provider's model list. The error text never contains the key. */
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

/**
 * `uas doctor --fix`: move `providers.<id>.apiKey` from config.json to .env.
 * A key whose variable already has a different value in .env is kept in
 * config.json (reported as `kept`) so no key is lost.
 */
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
    updateSavedProvider(globalDir, id, { apiKey: undefined });
    moved.push(id);
  }
  return { moved, kept };
}
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/provider-settings.test.ts && npm run typecheck`
Expected: 4 passed; typecheck no errors. The fake server answers every path, so only the `authorization` header decides the result.

- [ ] **Step 5: Commit**

```bash
git add src/runtime/provider-settings.ts tests/unit/provider-settings.test.ts
git commit -m "feat(runtime): provider rows, key check, move config keys to .env (Phase 7d)"
```

---

### Task 7: `uas provider list|on|off`

**Files:**
- Create: `src/control/cli/commands/provider.ts`
- Modify: `src/control/cli/index.ts` (import + `.register(providerCommand)` next to `.register(authCommand)`; add `globalDir` to `CliContext`)
- Test: `tests/unit/provider-command.test.ts`

**Interfaces:**
- Consumes: `providerRows` (Task 6), `setProviderOn` (Task 2), `MemoryTokenStore`/`KeychainTokenStore` from `src/security/token-store.ts`.
- Produces: `CliContext.globalDir?: string` (default `~/.uas`); `providerCommand: Command`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/provider-command.test.ts
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli } from '../../src/control/cli/index.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';

const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function setup(raw: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'uas-provider-cmd-'));
  dirs.push(dir);
  const out: string[] = [];
  const err: string[] = [];
  const ctx = {
    cwd: dir,
    config: UasConfigSchema.parse(raw),
    globalDir: dir,
    out: (l: string) => out.push(l),
    err: (l: string) => err.push(l),
    tokenStore: new MemoryTokenStore(),
  };
  return { dir, out, err, ctx, cli: createCli() };
}

describe('uas provider (Phase 7d)', () => {
  it('list shows everything off, and why Claude is locked', async () => {
    const { out, ctx, cli } = setup();
    expect(await cli.execute('provider', ['list'], ctx)).toBe(0);
    expect(out.find((l) => l.startsWith('ollama'))).toContain('off');
    expect(out.find((l) => l.startsWith('claude'))).toContain("Anthropic's terms do not allow");
  });

  it('on writes the switch to config.json and says to restart', async () => {
    const { dir, out, ctx, cli } = setup();
    expect(await cli.execute('provider', ['on', 'ollama'], ctx)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).providers.ollama).toEqual({ enabled: true });
    expect(out.join('\n')).toContain('Restart UAS');
    expect(await cli.execute('provider', ['off', 'ollama'], ctx)).toBe(0);
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).providers.ollama).toEqual({ enabled: false });
  });

  it('refuses a locked plan and an unknown id', async () => {
    const { err, ctx, cli } = setup();
    expect(await cli.execute('provider', ['on', 'claude'], ctx)).toBe(1);
    expect(err.join('\n')).toContain("Anthropic's terms do not allow");
    expect(await cli.execute('provider', ['on', 'nope'], ctx)).toBe(2);
    expect(err.join('\n')).toContain('Unknown provider "nope"');
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/provider-command.test.ts`
Expected: FAIL — unknown command `provider`

- [ ] **Step 3: Write minimal implementation**

```ts
// src/control/cli/commands/provider.ts
/**
 * UAS — `uas provider` (Phase 7d): turn model providers on and off.
 *
 *   uas provider list        every provider and plan: on/off, key or login, note
 *   uas provider on <id>     turn one on (writes ~/.uas/config.json)
 *   uas provider off <id>    turn one off
 *
 * Nothing is on by default. Changes apply when UAS starts again.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { providerRows, type ProviderRow } from '../../../runtime/provider-settings.js';
import { setProviderOn } from '../../../runtime/provider-switches.js';
import { KeychainTokenStore } from '../../../security/token-store.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const USAGE = 'uas provider <list | on <id> | off <id>>';

const CREDENTIAL: Readonly<Record<ProviderRow['credential'], string>> = {
  shell: 'key from your shell',
  envFile: 'key in ~/.uas/.env',
  login: 'signed in',
  none: 'no key',
  'not-needed': 'no key needed',
};

export const providerCommand: Command = {
  name: 'provider',
  description: 'turn model providers on and off (nothing is on by default)',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', id] = args.positionals;
    const store = ctx.tokenStore ?? new KeychainTokenStore();
    const rows = await providerRows(ctx.config, {
      signedIn: async (planId) => (await store.get(planId).catch(() => undefined)) !== undefined,
    });

    if (action === 'list') {
      for (const r of rows) {
        const state = r.locked ? 'locked' : r.enabled ? 'on' : 'off';
        const cred = r.locked ? '' : ` · ${CREDENTIAL[r.credential]}`;
        ctx.out(`${r.id.padEnd(12)} ${state.padEnd(6)} ${r.name}${cred}${r.note !== undefined ? ` — ${r.note}` : ''}`);
      }
      return 0;
    }

    if ((action !== 'on' && action !== 'off') || id === undefined) {
      ctx.err(USAGE);
      return 2;
    }
    const row = rows.find((r) => r.id === id);
    if (row === undefined) {
      ctx.err(`Unknown provider "${id}". See: uas provider list`);
      return 2;
    }
    if (action === 'on' && row.locked) {
      ctx.err(`${row.name} cannot be turned on: ${row.note ?? 'locked'}`);
      return 1;
    }
    setProviderOn(ctx.globalDir ?? join(homedir(), '.uas'), id, action === 'on');
    ctx.out(`${row.name} is ${action}. Restart UAS to apply (uas serve).`);
    if (action === 'on' && row.kind === 'api' && row.credential === 'none') {
      ctx.out(`It still needs a key: set ${row.keyEnv ?? 'its key variable'}, or add the key in Settings.`);
    }
    if (action === 'on' && row.kind === 'plan' && row.credential !== 'login') {
      ctx.out(`It still needs sign-in: uas auth login ${id}`);
    }
    return 0;
  },
};
```

In `src/control/cli/index.ts`:
- Add to `CliContext`:

```ts
  /** Where global config and `.env` live (`uas provider`, `uas doctor --fix`). Defaults to `~/.uas`. */
  readonly globalDir?: string;
```

- Add `import { providerCommand } from './commands/provider.js';` next to the `authCommand` import, and `.register(providerCommand)` on the line after `.register(authCommand)`.
- Add `provider` to the command list in the file's top comment.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/provider-command.test.ts && npm run typecheck`
Expected: 3 passed; typecheck no errors

- [ ] **Step 5: Commit**

```bash
git add src/control/cli/commands/provider.ts src/control/cli/index.ts tests/unit/provider-command.test.ts
git commit -m "feat(cli): uas provider list|on|off (Phase 7d)"
```

---

### Task 8: `uas doctor` provider checks and `--fix`

**Files:**
- Modify: `src/runtime/doctor.ts` (signature + check 4), `src/control/cli/commands/doctor.ts`
- Test: `tests/unit/doctor-providers.test.ts`

**Interfaces:**
- Consumes: `savedProviders`, `isProviderOn` (Task 2), `moveConfigKeysToEnv` (Task 6), `CliContext.globalDir` (Task 7).
- Produces: `runDoctorChecks(config: UasConfig, cwd: string, globalDir?: string): Promise<DoctorCheck[]>`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/unit/doctor-providers.test.ts
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli } from '../../src/control/cli/index.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { runDoctorChecks } from '../../src/runtime/doctor.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const f of cleanup.splice(0)) f();
});
const tmp = (): string => {
  const d = mkdtempSync(join(tmpdir(), 'uas-doctor-'));
  cleanup.push(() => rmSync(d, { recursive: true, force: true }));
  return d;
};
const check = (checks: { name: string }[], name: string) => checks.find((c) => c.name === name);

describe('uas doctor provider checks (Phase 7d)', () => {
  it('fails "providers" when nothing is on, with the next step', async () => {
    const dir = tmp();
    const checks = await runDoctorChecks(UasConfigSchema.parse({}), dir, dir);
    expect(check(checks, 'providers')).toMatchObject({ ok: false });
    expect(JSON.stringify(check(checks, 'providers'))).toContain('uas provider list');
  });

  it('tells a user whose Ollama runs but is off how to turn it on', async () => {
    const server: Server = createServer((_req, res) => res.end('{"models":[]}'));
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    cleanup.push(() => server.close());
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const dir = tmp();
    const checks = await runDoctorChecks(UasConfigSchema.parse({ providers: { ollama: { baseUrl: url } } }), dir, dir);
    expect(check(checks, 'ollama')).toMatchObject({ ok: true, detail: 'Ollama is running but off. Turn it on: uas provider on ollama' });
  });

  it('fails when config.json holds a key, and --fix moves it to .env', async () => {
    const dir = tmp();
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ providers: { anthropic: { apiKey: 'sk-a' } } }));
    const config = UasConfigSchema.parse({});
    expect(check(await runDoctorChecks(config, dir, dir), 'keys in config.json')).toMatchObject({ ok: false });

    const out: string[] = [];
    const ctx = { cwd: dir, config, globalDir: dir, out: (l: string) => out.push(l), err: () => undefined };
    await createCli().execute('doctor', ['--fix'], ctx);
    expect(out[0]).toContain('Moved API keys to');
    expect(readFileSync(join(dir, '.env'), 'utf8')).toBe('ANTHROPIC_API_KEY=sk-a\n');
    expect(out.join('\n')).not.toContain('sk-a');
    expect(check(await runDoctorChecks(config, dir, dir), 'keys in config.json')).toMatchObject({ ok: true });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/unit/doctor-providers.test.ts`
Expected: FAIL — `providers` check is `ok: true`; no `ollama` or `keys in config.json` checks

- [ ] **Step 3: Write minimal implementation**

In `src/runtime/doctor.ts`, add imports, and add `providerEndpoint` to the existing `./factory.js` import:

```ts
import { homedir } from 'node:os';
import { isProviderOn, savedProviders } from './provider-switches.js';
import { buildProviderRouter, providerEndpoint, resolveHomeDir } from './factory.js';
```

Change the signature:

```ts
export async function runDoctorChecks(
  config: UasConfig,
  cwd: string,
  globalDir: string = join(homedir(), '.uas')
): Promise<DoctorCheck[]> {
```

Replace check 4 (from the `// 4. Providers` comment to the end of its `checks.push`) with:

```ts
  // 4. Providers: exactly what the real router registers (no model call).
  // Phase 7d: nothing is on by default, so "none on" fails with the next step.
  const providerIds = buildProviderRouter(config).providerIds;
  checks.push({
    name: 'providers',
    ok: providerIds.length > 0,
    detail:
      providerIds.length === 0
        ? 'No provider is on. Run: uas provider list, then: uas provider on <id>'
        : `${providerIds.join(', ')} · ` +
          (config.defaultModel !== undefined
            ? `default model ${config.defaultModel}`
            : 'no defaultModel (pass --model, or set it in ~/.uas/config.json)'),
  });
  // Keys belong in environment variables, not in config.json.
  const keyed = Object.entries(savedProviders(globalDir))
    .filter(([, p]) => typeof p['apiKey'] === 'string')
    .map(([id]) => id);
  checks.push({
    name: 'keys in config.json',
    ok: keyed.length === 0,
    detail:
      keyed.length === 0
        ? 'none (keys come from environment variables)'
        : `found for ${keyed.join(', ')}; UAS no longer reads them. Run: uas doctor --fix (moves them to ~/.uas/.env)`,
  });
  // Users who relied on Ollama being on by default: a local check only.
  if (!isProviderOn(config, 'ollama')) {
    const url = providerEndpoint(config, 'ollama');
    const running =
      url !== undefined &&
      (await fetch(`${url.replace(/\/+$/, '')}/api/tags`, { signal: AbortSignal.timeout(1000) }).then(
        (r) => r.ok,
        () => false
      ));
    if (running) {
      checks.push({ name: 'ollama', ok: true, detail: 'Ollama is running but off. Turn it on: uas provider on ollama' });
    }
  }
```

Replace `src/control/cli/commands/doctor.ts` with:

```ts
/**
 * UAS — `uas doctor` command (CC-001).
 *
 * Report system health: a list of pass/fail checks (see `runDoctorChecks`).
 * `--fix` first moves API keys from ~/.uas/config.json to ~/.uas/.env (Phase 7d);
 * it never turns a provider on. Exits 0 when all checks pass, 1 when any fail.
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import { runDoctorChecks } from '../../../runtime/doctor.js';
import { moveConfigKeysToEnv } from '../../../runtime/provider-settings.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'report system health (--fix moves API keys out of config.json)',
  usage: 'uas doctor [--fix]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const globalDir = ctx.globalDir ?? join(homedir(), '.uas');
    if (args.flags.get('fix') === true) {
      const { moved, kept } = moveConfigKeysToEnv(globalDir, ctx.config);
      ctx.out(
        moved.length === 0 ? 'Nothing to fix.' : `Moved API keys to ${join(globalDir, '.env')}: ${moved.join(', ')}`
      );
      if (kept.length > 0) {
        ctx.out(`Kept in config.json (${join(globalDir, '.env')} already has a different key): ${kept.join(', ')}`);
      }
      ctx.out('');
    }
    const checks = await runDoctorChecks(ctx.config, ctx.cwd, globalDir);
    for (const check of checks) ctx.out(`${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`);
    const allOk = checks.every((c) => c.ok);
    ctx.out('');
    ctx.out(allOk ? 'All checks passed.' : 'Some checks failed.');
    return allOk ? 0 : 1;
  },
};
```

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/unit/doctor-providers.test.ts && npm run typecheck`
Expected: 3 passed; typecheck no errors

- [ ] **Step 5: Fix older doctor tests**

Run: `npm test`
Expected: all pass. Any older test that expects `uas doctor` (or `GET /api/v1/doctor`) to pass with an empty config now adds `providers: { ollama: { enabled: true } }` to that config, or expects `ok: false` with `No provider is on`.

- [ ] **Step 6: Commit**

```bash
git add src/runtime/doctor.ts src/control/cli/commands/doctor.ts tests/unit/doctor-providers.test.ts
git commit -m "feat(doctor): provider checks; --fix moves keys from config.json to .env (Phase 7d)"
```

(Add any older test file changed in Step 5.)

---

### Task 9: Settings API for providers

**Files:**
- Modify: `src/security/identity.ts:48-52` (`requiredPermission`)
- Modify: `src/interop/api/server.ts` (imports; new route blocks right after the `POST /api/v1/routing` block, inside `handle`)
- Test: `tests/integration/control/provider-settings-api.test.ts`

**Interfaces:**
- Consumes: `providerRows`, `checkKey` (Task 6); `setProviderOn`, `updateSavedProvider`, `savedProviders`, `keyEnvName`, `PROVIDER_ID` (Task 2); `writeEnvValue`, `loadedFromEnvFile` (Task 1).
- Produces:
  - `GET /api/v1/settings` → `{ providers: ProviderRow[] }` (saved settings, so a change shows before restart)
  - `POST /api/v1/settings/providers/:id` `{ enabled: boolean }` → `{ ok: true, restartRequired: true }`; 409 for a locked plan
  - `PUT /api/v1/settings/providers/:id/key` `{ key: string }` → `{ ok: true, restartRequired: true, shadowedByShell: boolean, check: { works: boolean, error?: string } }`
  - `DELETE /api/v1/settings/providers/:id/key` → `{ ok: true, restartRequired: true }`
  - `POST /api/v1/settings/providers` `{ id, baseUrl, apiKeyEnv? }` → `{ ok: true, restartRequired: true }`
  - Every write needs `admin`.

- [ ] **Step 1: Write the failing test**

```ts
// tests/integration/control/provider-settings-api.test.ts
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { requiredPermission } from '../../../src/security/identity.js';
import { loadedFromEnvFile } from '../../../src/infrastructure/config/env-file.js';
import { textResponse } from '../../unit/runtime/mock-provider.js';

interface Harness {
  runtime: UasRuntime;
  server: UasApiServer;
  base: string;
  root: string;
  home: string;
}
const open: Harness[] = [];
const extra: Array<() => void> = [];

async function start(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'uas-settings-api-'));
  const runtime = createRuntime({
    provider: { chat: async () => textResponse('ok') },
    cwd: root,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'memory'),
  });
  const home = join(root, 'home');
  const server = new UasApiServer({ runtime, port: 0, configDir: home });
  const h = { runtime, server, base: server.baseUrl(await server.listen()), root, home };
  open.push(h);
  return h;
}

afterEach(async () => {
  for (const f of extra.splice(0)) f();
  for (const h of open.splice(0)) {
    await h.server.close();
    h.runtime.close();
    await rm(h.root, { recursive: true, force: true });
  }
  delete process.env['UAS_LMTEST_API_KEY'];
  loadedFromEnvFile.delete('UAS_LMTEST_API_KEY');
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;
async function call(h: Harness, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json; text: string }> {
  const res = await fetch(`${h.base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  const text = await res.text();
  return { status: res.status, json: JSON.parse(text) as Json, text };
}

describe('Settings API (Phase 7d)', () => {
  it('needs admin for every settings write', () => {
    expect(requiredPermission('GET', '/api/v1/settings')).toBe('read');
    expect(requiredPermission('POST', '/api/v1/settings/providers/ollama')).toBe('admin');
    expect(requiredPermission('PUT', '/api/v1/settings/providers/x/key')).toBe('admin');
  });

  it('lists providers, turns one on in config.json (0600), and refuses a locked plan', async () => {
    const h = await start();
    const got = await call(h, 'GET', '/api/v1/settings');
    expect(got.status).toBe(200);
    expect(got.json['providers'].find((p: Json) => p['id'] === 'claude')).toMatchObject({ locked: true, enabled: false });

    const on = await call(h, 'POST', '/api/v1/settings/providers/ollama', { enabled: true });
    expect(on.json).toEqual({ ok: true, restartRequired: true });
    expect(JSON.parse(await readFile(join(h.home, 'config.json'), 'utf8')).providers.ollama).toEqual({ enabled: true });
    expect((await stat(join(h.home, 'config.json'))).mode & 0o777).toBe(0o600);
    const after = await call(h, 'GET', '/api/v1/settings');
    expect(after.json['providers'].find((p: Json) => p['id'] === 'ollama')['enabled']).toBe(true);

    expect((await call(h, 'POST', '/api/v1/settings/providers/ollama', { enabled: 'yes' })).status).toBe(400);
    expect((await call(h, 'POST', '/api/v1/settings/providers/claude', { enabled: true })).status).toBe(409);
  });

  it('adds a custom endpoint, saves its key to .env, checks it, and never sends the key back', async () => {
    const fake: Server = createServer((req, res) => {
      const ok = req.headers.authorization === 'Bearer sk-lm-good';
      res.writeHead(ok ? 200 : 401, { 'content-type': 'application/json' });
      res.end(JSON.stringify(ok ? { data: [{ id: 'm1' }] } : { error: { message: 'bad key' } }));
    });
    await new Promise<void>((r) => fake.listen(0, '127.0.0.1', r));
    extra.push(() => fake.close());
    const url = `http://127.0.0.1:${(fake.address() as AddressInfo).port}/v1`;
    const h = await start();

    const added = await call(h, 'POST', '/api/v1/settings/providers', { id: 'lmtest', baseUrl: url });
    expect(added.json).toEqual({ ok: true, restartRequired: true });
    expect(JSON.parse(await readFile(join(h.home, 'config.json'), 'utf8')).providers.lmtest).toEqual({
      baseUrl: url,
      enabled: true,
    });

    const saved = await call(h, 'PUT', '/api/v1/settings/providers/lmtest/key', { key: 'sk-lm-good' });
    expect(saved.json).toMatchObject({ ok: true, shadowedByShell: false, check: { works: true } });
    expect(saved.text).not.toContain('sk-lm-good');
    expect(await readFile(join(h.home, '.env'), 'utf8')).toBe('UAS_LMTEST_API_KEY=sk-lm-good\n');
    expect((await stat(join(h.home, '.env'))).mode & 0o777).toBe(0o600);

    const row = (await call(h, 'GET', '/api/v1/settings')).json['providers'].find((p: Json) => p['id'] === 'lmtest');
    expect(row).toMatchObject({ credential: 'envFile', keyEnv: 'UAS_LMTEST_API_KEY' });
    expect(JSON.stringify(row)).not.toContain('sk-lm-good');

    const bad = await call(h, 'PUT', '/api/v1/settings/providers/lmtest/key', { key: 'sk-lm-bad' });
    expect(bad.json['check'].works).toBe(false);

    await call(h, 'DELETE', '/api/v1/settings/providers/lmtest/key');
    expect(await readFile(join(h.home, '.env'), 'utf8')).toBe('');
  });

  it('refuses a bad id, a bad URL, a provider with no key, and an empty key', async () => {
    const h = await start();
    expect((await call(h, 'POST', '/api/v1/settings/providers', { id: 'Bad Id', baseUrl: 'http://x' })).status).toBe(400);
    expect((await call(h, 'POST', '/api/v1/settings/providers', { id: 'ok', baseUrl: 'not a url' })).status).toBe(400);
    expect((await call(h, 'PUT', '/api/v1/settings/providers/ollama/key', { key: 'x' })).status).toBe(400);
    expect((await call(h, 'PUT', '/api/v1/settings/providers/anthropic/key', { key: '' })).status).toBe(400);
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run tests/integration/control/provider-settings-api.test.ts`
Expected: FAIL — `requiredPermission('POST', '/api/v1/settings/providers/ollama')` is `'write'`, and the routes return 404

- [ ] **Step 3: Write minimal implementation**

In `src/security/identity.ts`, inside `requiredPermission`, after the `/api/v1/routing` line:

```ts
  // Provider settings write the server's global config and ~/.uas/.env (Phase 7d).
  if (path.startsWith('/api/v1/settings') && method !== 'GET') return 'admin';
```

In `src/interop/api/server.ts`, add imports:

```ts
import { loadedFromEnvFile, writeEnvValue } from '../../infrastructure/config/env-file.js';
import { checkKey, providerRows } from '../../runtime/provider-settings.js';
import {
  keyEnvName,
  PROVIDER_ID,
  savedProviders,
  setProviderOn,
  updateSavedProvider,
} from '../../runtime/provider-switches.js';
import { KeychainTokenStore } from '../../security/token-store.js';
```

Right after the `if (path === '/api/v1/routing' && method === 'POST') { ... }` block in `handle`, add:

```ts
    // Phase 7d: provider settings. The list reads the saved settings, so a
    // change shows at once; the running router changes when UAS starts again.
    if (path === '/api/v1/settings' || path.startsWith('/api/v1/settings/')) {
      const settingsConfig = {
        ...this.runtime.config,
        providers: { ...this.runtime.config.providers, ...savedProviders(this.configDir) },
      };
      if (path === '/api/v1/settings' && method === 'GET') {
        const store = new KeychainTokenStore();
        const providers = await providerRows(settingsConfig, {
          signedIn: async (id) => (await store.get(id).catch(() => undefined)) !== undefined,
        });
        return sendJson(res, 200, { providers });
      }
      if (path === '/api/v1/settings/providers' && method === 'POST') {
        const body = await readJsonBody(req);
        const id = body['id'];
        const baseUrl = body['baseUrl'];
        const apiKeyEnv = body['apiKeyEnv'];
        if (typeof id !== 'string' || !PROVIDER_ID.test(id) || ['anthropic', 'openai', 'gemini', 'ollama'].includes(id)) {
          return sendJson(res, 400, { error: '`id` must be a new id: lowercase letters, digits, _ and -' });
        }
        if (typeof baseUrl !== 'string' || !URL.canParse(baseUrl) || !/^https?:$/.test(new URL(baseUrl).protocol)) {
          return sendJson(res, 400, { error: '`baseUrl` must be an http(s) URL' });
        }
        if (apiKeyEnv !== undefined && (typeof apiKeyEnv !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(apiKeyEnv))) {
          return sendJson(res, 400, { error: '`apiKeyEnv` must be a variable name' });
        }
        updateSavedProvider(this.configDir, id, {
          baseUrl,
          enabled: true, // adding it is the user's own action
          ...(apiKeyEnv !== undefined ? { apiKeyEnv } : {}),
        });
        return sendJson(res, 200, { ok: true, restartRequired: true });
      }
      const providerPath = /^\/api\/v1\/settings\/providers\/([a-z0-9][a-z0-9_-]{0,63})(\/key)?$/.exec(path);
      if (providerPath !== null) {
        const id = providerPath[1] as string;
        const row = (await providerRows(settingsConfig)).find((r) => r.id === id);
        if (row === undefined) return sendJson(res, 404, { error: `Unknown provider "${id}"` });

        if (providerPath[2] === undefined && method === 'POST') {
          const enabled = (await readJsonBody(req))['enabled'];
          if (typeof enabled !== 'boolean') return sendJson(res, 400, { error: '`enabled` must be true or false' });
          if (enabled && row.locked) return sendJson(res, 409, { error: row.note ?? 'This plan is locked' });
          setProviderOn(this.configDir, id, enabled);
          return sendJson(res, 200, { ok: true, restartRequired: true });
        }

        if (providerPath[2] === '/key' && (method === 'PUT' || method === 'DELETE')) {
          const name = keyEnvName(settingsConfig, id);
          if (name === undefined || row.kind === 'plan') {
            return sendJson(res, 400, { error: `${row.name} does not use an API key` });
          }
          const envPath = join(this.configDir, '.env');
          if (method === 'DELETE') {
            writeEnvValue(envPath, name, undefined);
            if (loadedFromEnvFile.delete(name)) delete process.env[name];
            this.runtime.audit.record({ actor: principal.user.id, action: 'provider.key.removed', target: id });
            return sendJson(res, 200, { ok: true, restartRequired: true });
          }
          const raw = (await readJsonBody(req))['key'];
          const key = typeof raw === 'string' ? raw.trim() : '';
          if (key === '' || /[\r\n]/.test(key)) return sendJson(res, 400, { error: '`key` must be one line of text' });
          writeEnvValue(envPath, name, key);
          const shadowedByShell = process.env[name] !== undefined && !loadedFromEnvFile.has(name);
          if (!shadowedByShell) {
            process.env[name] = key;
            loadedFromEnvFile.add(name);
          }
          this.runtime.audit.record({ actor: principal.user.id, action: 'provider.key.set', target: id });
          const baseUrl = row.baseUrl ?? providerEndpoint(settingsConfig, id) ?? '';
          const check = await checkKey(id, key, baseUrl);
          return sendJson(res, 200, { ok: true, restartRequired: true, shadowedByShell, check });
        }
      }
    }
```

(`principal` is the variable set near the top of `handle`; `providerEndpoint`, `join`, `readJsonBody` and `sendJson` are already imported or defined in `server.ts`.)

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run tests/integration/control/provider-settings-api.test.ts && npm run typecheck`
Expected: 4 passed; typecheck no errors

- [ ] **Step 5: Run everything**

Run: `npm run typecheck && npm run lint && npm test`
Expected: typecheck clean, lint clean (no problems in `src`/`tests`), all tests pass

- [ ] **Step 6: Commit**

```bash
git add src/security/identity.ts src/interop/api/server.ts tests/integration/control/provider-settings-api.test.ts
git commit -m "feat(api): settings routes for provider switches, keys and custom endpoints (Phase 7d)"
```

---

### Task 10: Release note

**Files:**
- Modify: `README.md` (a short "Providers" part)
- Create or modify: `CHANGELOG.md`

- [ ] **Step 1: Write the note**

Add to `CHANGELOG.md` under a new `## Unreleased` heading (create the file with `# Changelog` as the first line if it does not exist):

```markdown
### Changed — nothing is on by default (Phase 7d)

- No model provider is on until you turn it on. This includes Ollama, which used to be always on.
  Run `uas provider list`, then `uas provider on <id>` (for example `uas provider on ollama`), and restart UAS.
- API keys come only from environment variables (`ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GEMINI_API_KEY`,
  or `providers.<id>.apiKeyEnv` for your own endpoints). `~/.uas/.env` is loaded at start-up; the shell wins.
  `providers.<id>.apiKey` in `~/.uas/config.json` is no longer read: run `uas doctor --fix` to move it.
- Plan sign-in: Claude plans are locked (Anthropic's terms). ChatGPT/Codex is locked until UAS has its own
  OpenAI client ID. Gemini and Copilot plans are locked until their rules are checked.
```

Add the same three points, one line each, under a `## Providers` heading in `README.md`.

- [ ] **Step 2: Commit**

```bash
git add CHANGELOG.md README.md
git commit -m "docs: nothing is on by default; keys from env; plan notes (Phase 7d)"
```

---

## Self-review (done while writing)

- **Spec coverage:** switches (Tasks 2, 4); env keys and `.env` (Tasks 1, 2, 9); key never returned (Tasks 6, 9); key check (Tasks 6, 9); audit without the value (Task 9); config `apiKey` ignored and `--fix` (Tasks 4, 6, 8); plan notes and no bypass (Tasks 5, 7, 9); clear "no provider" error (Tasks 3, 4); `uas provider` (Task 7); doctor warnings (Task 8); admin-only writes (Task 9); release notes (Task 10). The Settings page, dashboard sign-in, Default model, Spending limit and the first-run banner are Plan 2.
- **Open item 1 (apply at once or restart):** this plan follows `POST /api/v1/routing`: `restartRequired: true`. Plan 2 can add live apply.
- **Open items 2–3 (Gemini/Copilot terms, OpenAI client ID):** not code; tracked in `UASplan.md` Phase 7d.
- **Key check:** `checkKey` sends its own model-list request. The adapters' `listModels()` return a cache on any error (local-first), so they cannot tell a bad key from a good one.
- **Checked against the code (2026-12-14):** `ModelRouter.resolve`, `subscriptionPlans` order (built-in plans first), `disabledReason` texts, `ApiKeyAuth` headers, `apiRoot`, `defaultFetch`, `runtime.audit.record`, `principal.user.id`, `this.configDir`, `--fix` parses to `true`.
- **Names used across tasks:** `isProviderOn`, `keyEnvName`, `providerKey`, `savedProviders`, `updateSavedProvider`, `setProviderOn`, `PROVIDER_ID` (Task 2); `loadedFromEnvFile`, `parseEnvFile`, `writeEnvValue`, `loadEnvFile` (Task 1); `NO_PROVIDER_ON`, `strict` (Task 3); `ProviderRow`, `providerRows`, `checkKey`, `moveConfigKeysToEnv` (Task 6); `CliContext.globalDir` (Task 7). Each is defined once and used with the same signature.
