import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadedFromEnvFile } from '../../src/infrastructure/config/env-file.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { BUILTIN_SUBSCRIPTIONS, signIn } from '../../src/intelligence/providers/subscription.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { jsonResponse, mockFetch } from './provider-mocks.js';

const OPENROUTER = BUILTIN_SUBSCRIPTIONS.find((p) => p.id === 'openrouter')!;
const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  loadedFromEnvFile.clear();
});

function tempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'uas-openrouter-'));
  dirs.push(dir);
  return dir;
}

/** Plays the browser: OpenRouter sends the user back to `callback_url` with a code. */
async function comeBack(pageUrl: string): Promise<URL> {
  const page = new URL(pageUrl);
  const back = new URL(page.searchParams.get('callback_url')!);
  back.hostname = '127.0.0.1'; // the loopback server listens on 127.0.0.1 (spec risk R3)
  back.searchParams.set('code', 'or-code');
  await globalThis.fetch(back);
  return page;
}

/** OpenRouter's key exchange answers `key`; loopback calls go to the real fetch. */
function stubExchange(key: string): void {
  const real = globalThis.fetch;
  vi.stubGlobal('fetch', (url: string | URL, init?: RequestInit) =>
    String(url).startsWith('https://openrouter.ai/') ? Promise.resolve(jsonResponse({ key })) : real(url, init)
  );
}

function cliContext(store: MemoryTokenStore, out: string[]): CliContext {
  const globalDir = tempDir();
  return {
    cwd: globalDir,
    globalDir,
    config: loadConfig({ cwd: globalDir, globalDir, env: {} }),
    out: (line) => out.push(line),
    err: (line) => out.push(line),
    tokenStore: store,
    openUrl: async (url) => {
      await comeBack(url);
    },
  };
}

describe('OpenRouter sign-in', () => {
  it('key exchange: PKCE page on localhost, JSON exchange; the key comes back as the token', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ key: 'sk-or-new' })]);
    let page!: URL;
    const tokens = await signIn(OPENROUTER, {
      fetch,
      openUrl: async (url) => {
        page = new URL(url); // set before the redirect: sign-in can finish before comeBack() returns
        await comeBack(url);
      },
    });
    expect(page.origin + page.pathname).toBe('https://openrouter.ai/auth');
    expect(page.searchParams.get('callback_url')).toMatch(/^http:\/\/localhost:\d+\/callback$/);
    expect(page.searchParams.get('key_label')).toBe('UAS');
    expect(page.searchParams.get('code_challenge_method')).toBe('S256');
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/auth/keys');
    const body = JSON.parse(calls[0]?.init?.body ?? '{}') as Record<string, string>;
    expect(body).toMatchObject({ code: 'or-code', code_challenge_method: 'S256' });
    expect(createHash('sha256').update(body['code_verifier']!).digest('base64url')).toBe(
      page.searchParams.get('code_challenge')
    );
    expect(tokens).toEqual({ accessToken: 'sk-or-new' });
  });

  it('uas auth login: keychain by default; --save-to env writes ~/.uas/.env (0600); never two copies', async () => {
    vi.stubEnv('OPENROUTER_API_KEY', undefined as unknown as string); // the real shell must not change the result
    const store = new MemoryTokenStore();
    const out: string[] = [];
    const ctx = cliContext(store, out);
    const envPath = join(ctx.globalDir!, '.env');
    const cli = createCli();

    stubExchange('sk-or-1');
    expect(await cli.execute('auth', ['login', 'openrouter'], ctx)).toBe(0);
    expect(await store.get('openrouter')).toEqual({ accessToken: 'sk-or-1' });

    stubExchange('sk-or-2');
    expect(await cli.execute('auth', ['login', 'openrouter', '--save-to', 'env'], ctx)).toBe(0);
    expect(readFileSync(envPath, 'utf8')).toContain('OPENROUTER_API_KEY=sk-or-2');
    expect(statSync(envPath).mode & 0o777).toBe(0o600);
    expect(await store.get('openrouter')).toBeUndefined();

    stubExchange('sk-or-3');
    expect(await cli.execute('auth', ['login', 'openrouter'], ctx)).toBe(0);
    expect(readFileSync(envPath, 'utf8')).not.toContain('OPENROUTER_API_KEY');
    expect(await store.get('openrouter')).toEqual({ accessToken: 'sk-or-3' });

    expect(await cli.execute('auth', ['login', 'chatgpt', '--save-to', 'env'], ctx)).toBe(2); // a plan: keychain only
    expect(out.join('\n')).not.toMatch(/sk-or-/);
  });

  it('uas auth logout: deletes the keychain copy, warns about a shell key, links to openrouter.ai/keys', async () => {
    const store = new MemoryTokenStore();
    await store.set('openrouter', { accessToken: 'sk-or-1' });
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-shell');
    const out: string[] = [];
    expect(await createCli().execute('auth', ['logout', 'openrouter'], cliContext(store, out))).toBe(0);
    expect(await store.get('openrouter')).toBeUndefined();
    const text = out.join('\n');
    expect(text).toContain('OPENROUTER_API_KEY is still set');
    expect(text).toContain('https://openrouter.ai/keys');
    expect(text).not.toMatch(/sk-or-/);
  });

  it('dashboard: sign-in saves the key in the keychain; sign-out returns the cancel link', async () => {
    const store = new MemoryTokenStore();
    const { fetch } = mockFetch([jsonResponse({ key: 'sk-or-dash' })]);
    const sessions = new SubscriptionSessions(store, fetch);
    const dir = tempDir();
    const config = loadConfig({ cwd: dir, globalDir: dir, env: {} });

    const started = await sessions.start(config, 'openrouter');
    expect(started.state).toBe('pending');
    await comeBack(started.verificationUrl!);
    await vi.waitFor(async () => expect((await sessions.status('openrouter')).state).toBe('signed-in'));
    expect(await store.get('openrouter')).toEqual({ accessToken: 'sk-or-dash' });

    expect(await sessions.logout(config, 'openrouter')).toMatchObject({
      state: 'signed-out',
      note: expect.stringContaining('https://openrouter.ai/keys'),
    });
    expect(await store.get('openrouter')).toBeUndefined();
  });

  it('dashboard: sign-in with an old key in ~/.uas/.env keeps one copy (D2): the keychain', async () => {
    const store = new MemoryTokenStore();
    const { fetch } = mockFetch([jsonResponse({ key: 'sk-or-new' })]);
    const dir = tempDir();
    const envPath = join(dir, '.env');
    writeFileSync(envPath, 'OPENROUTER_API_KEY=sk-or-old\nOTHER=keep\n', { mode: 0o600 });
    const sessions = new SubscriptionSessions(store, fetch, undefined, envPath);
    const config = loadConfig({ cwd: dir, globalDir: dir, env: {} });

    const started = await sessions.start(config, 'openrouter');
    await comeBack(started.verificationUrl!);
    await vi.waitFor(async () => expect((await sessions.status('openrouter')).state).toBe('signed-in'));
    expect(await store.get('openrouter')).toEqual({ accessToken: 'sk-or-new' });
    const env = readFileSync(envPath, 'utf8');
    expect(env).not.toContain('OPENROUTER_API_KEY');
    expect(env).toContain('OTHER=keep');
  });
});
