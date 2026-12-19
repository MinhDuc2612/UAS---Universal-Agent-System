/**
 * IN-015 — subscription sign-in: terms gate, mocked device-code + PKCE
 * flows, refresh, revocation, token secrecy, keychain store, quota fallback.
 */
import { createHash } from 'node:crypto';
import { inspect } from 'node:util';
import { describe, expect, it } from 'vitest';
import {
  BUILTIN_SUBSCRIPTIONS,
  PlanQuota,
  SubscriptionAuth,
  SubscriptionProvider,
  disabledReason,
  revokeTokens,
  signIn,
  signInDeviceCode,
  signInPkce,
  type OAuthClient,
  type SubscriptionAdapter,
} from '../../src/intelligence/providers/subscription.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import { OpenAIAdapter } from '../../src/intelligence/providers/openai.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import type { ChatRequest, ProviderAdapter } from '../../src/intelligence/providers/interface.js';
import { KeychainTokenStore, MemoryTokenStore, type CommandRunner } from '../../src/security/token-store.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { buildProviderRouter, subscriptionPlans } from '../../src/runtime/factory.js';
import { createCli } from '../../src/control/cli/index.js';
import { jsonResponse, mockFetch } from './provider-mocks.js';

const ACCESS = 'at-SECRET-1111';
const REFRESH = 'rt-SECRET-2222';
const OAUTH: OAuthClient = {
  clientId: 'uas-test',
  tokenUrl: 'https://auth.example/token',
  deviceUrl: 'https://auth.example/device',
  authorizeUrl: 'https://auth.example/authorize',
  revokeUrl: 'https://auth.example/revoke',
  scopes: ['chat'],
};
const PLAN: SubscriptionAdapter = {
  id: 'myplan',
  name: 'My plan',
  method: 'device-code',
  terms: 'allowed',
  termsNote: '',
  oauth: OAUTH,
};
const form = (body: string | undefined): Record<string, string> => Object.fromEntries(new URLSearchParams(body ?? ''));
const req = (model: string): ChatRequest => ({
  model,
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
});
const completion = (text: string) =>
  jsonResponse({
    id: 'c1',
    choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 10, completion_tokens: 5 },
  });

describe('IN-015 terms gate', () => {
  it('ships the plans without a usable sign-in disabled, says why, and refuses sign-in', async () => {
    for (const id of ['claude', 'gemini-plan', 'copilot']) {
      expect(disabledReason(BUILTIN_SUBSCRIPTIONS.find((p) => p.id === id)!)).toBeDefined();
    }
    await expect(signIn(BUILTIN_SUBSCRIPTIONS[0]!)).rejects.toThrow(/Claude plan.*disabled/);
  });

  it('registers only configured plans whose terms are allowed (never a reserved id)', () => {
    const plan = (terms: string) => ({
      baseUrl: 'https://llm.example/v1',
      method: 'device-code',
      clientId: 'c',
      tokenUrl: 'https://auth.example/token',
      deviceUrl: 'https://auth.example/device',
      terms,
    });
    const config = UasConfigSchema.parse({
      providers: { ok: { enabled: true } },
      subscriptions: { ok: plan('allowed'), maybe: plan('unconfirmed'), claude: plan('allowed') },
    });
    const ids = buildProviderRouter(config, undefined, { tokenStore: new MemoryTokenStore() }).providerIds;
    expect(ids).toContain('ok');
    expect(ids).not.toContain('maybe');
    expect(ids).not.toContain('claude');
    const reserved = subscriptionPlans(config).find((p) => p.endpoint !== undefined && p.adapter.id === 'claude');
    expect(disabledReason(reserved!.adapter)).toMatch(/already a provider or plan id/);
    expect(() =>
      UasConfigSchema.parse({ subscriptions: { x: { ...plan('allowed'), tokenUrl: 'http://auth.example/t' } } })
    ).toThrow(/https/);
  });
});

describe('IN-015 sign-in (mocked OAuth)', () => {
  it('device code: shows the code, waits on pending and slow_down, returns tokens', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        device_code: 'dc',
        user_code: 'ABCD-1234',
        verification_uri: 'https://auth.example/activate',
        interval: 1,
      }),
      jsonResponse({ error: 'authorization_pending' }, 400),
      jsonResponse({ error: 'slow_down' }, 400),
      jsonResponse({ access_token: ACCESS, refresh_token: REFRESH, expires_in: 3600 }),
    ]);
    const shown: string[] = [];
    const waits: number[] = [];
    const tokens = await signInDeviceCode(OAUTH, {
      fetch,
      now: () => 1000,
      sleep: async (ms) => void waits.push(ms),
      showCode: (p) => shown.push(`${p.userCode}@${p.verificationUri}`),
    });
    expect(tokens).toEqual({ accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 1000 + 3_600_000 });
    expect(shown).toEqual(['ABCD-1234@https://auth.example/activate']);
    expect(waits).toEqual([1000, 1000, 6000]); // slow_down adds 5 s
    expect(form(calls[3]?.init?.body)).toMatchObject({
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code: 'dc',
    });
  });

  it('device code: a denied sign-in fails without retrying', async () => {
    const { fetch } = mockFetch([
      jsonResponse({ device_code: 'dc', user_code: 'U', verification_uri: 'https://a.example' }),
      jsonResponse({ error: 'access_denied', error_description: 'user said no' }, 400),
    ]);
    await expect(signInDeviceCode(OAUTH, { fetch, sleep: async () => undefined })).rejects.toThrow(
      'access_denied: user said no'
    );
  });

  it('PKCE: S256 challenge, loopback redirect with state check, code exchange with the verifier', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ access_token: ACCESS, expires_in: 60 })]);
    let challenge = '';
    const tokens = await signInPkce(OAUTH, {
      fetch,
      openUrl: async (url) => {
        const u = new URL(url);
        expect(u.origin + u.pathname).toBe(OAUTH.authorizeUrl);
        expect(u.searchParams.get('code_challenge_method')).toBe('S256');
        challenge = u.searchParams.get('code_challenge') ?? '';
        // The "browser": the provider redirects back to the loopback server.
        const back = await globalThis.fetch(
          `${u.searchParams.get('redirect_uri')}?code=the-code&state=${u.searchParams.get('state')}`
        );
        expect(back.status).toBe(200);
      },
    });
    expect(tokens.accessToken).toBe(ACCESS);
    const sent = form(calls[0]?.init?.body);
    expect(sent).toMatchObject({ grant_type: 'authorization_code', code: 'the-code' });
    expect(createHash('sha256').update(sent['code_verifier']!).digest('base64url')).toBe(challenge);
  });

  it('PKCE: a redirect with the wrong state is refused', async () => {
    const { fetch } = mockFetch([]);
    await expect(
      signInPkce(OAUTH, {
        fetch,
        openUrl: async (url) => {
          const redirect = new URL(url).searchParams.get('redirect_uri');
          await globalThis.fetch(`${redirect}?code=c&state=forged`);
        },
      })
    ).rejects.toThrow('state_mismatch');
  });
});

describe('IN-015 tokens: refresh, secrecy, revocation, keychain', () => {
  it('refreshes an expired token, saves it, and keeps tokens out of JSON, inspect and errors', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: 'old', refreshToken: REFRESH, expiresAt: 1000 });
    const { fetch, calls } = mockFetch([jsonResponse({ access_token: ACCESS, expires_in: 3600 })]);
    const auth = new SubscriptionAuth(PLAN, store, { fetch, now: () => 1000 });
    await auth.ensureFresh();
    expect(auth.headers()).toEqual({ authorization: `Bearer ${ACCESS}` });
    expect(form(calls[0]?.init?.body)).toMatchObject({ grant_type: 'refresh_token', refresh_token: REFRESH });
    expect(await store.get('myplan')).toMatchObject({ accessToken: ACCESS, refreshToken: REFRESH }); // not rotated → kept
    for (const text of [JSON.stringify({ auth }), inspect(auth), String(auth)]) {
      expect(text).not.toContain(ACCESS);
      expect(text).not.toContain(REFRESH);
    }

    // A failed refresh: clear message, no token in it, must sign in again.
    await store.set('myplan', { accessToken: ACCESS, refreshToken: REFRESH, expiresAt: 0 });
    const { fetch: bad } = mockFetch([jsonResponse({ error: 'invalid_grant' }, 400)]);
    const expired = new SubscriptionAuth(PLAN, store, { fetch: bad, now: () => 1000 });
    const err = await expired.ensureFresh().catch((e: Error) => e);
    expect((err as Error).message).toMatch(/sign-in expired \(invalid_grant\)\. Run: uas auth login myplan/);
    expect((err as Error).message).not.toContain(REFRESH);
    expect(() => expired.headers()).toThrow(/Not signed in/);
  });

  it('two callers in the refresh window share one refresh and keep the rotated tokens', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: 'old', refreshToken: 'rt-1', expiresAt: 1000 });
    const posts: string[] = [];
    // The token endpoint rotates once; a reused refresh token is refused.
    const fetch: FetchFn = async (_url, init) => {
      const used = form(init?.body)['refresh_token'] ?? '';
      posts.push(used);
      await new Promise((r) => setTimeout(r, 10));
      if (used !== 'rt-1') return jsonResponse({ error: 'refresh_token_reused' }, 400);
      return jsonResponse({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 3600 });
    };
    const auth = new SubscriptionAuth(PLAN, store, { fetch, now: () => 1000 });
    await Promise.all([auth.ensureFresh(), auth.ensureFresh()]);
    expect(posts).toEqual(['rt-1']);
    expect(auth.headers()).toEqual({ authorization: 'Bearer at-2' });
    expect(await store.get('myplan')).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  it('a reuse error after another process already refreshed keeps its tokens', async () => {
    const store = new MemoryTokenStore();
    await store.set('myplan', { accessToken: 'old', refreshToken: 'rt-1', expiresAt: 1000 });
    const fetch: FetchFn = async () => {
      // The other process saved its tokens while our request was in flight.
      await store.set('myplan', { accessToken: 'at-2', refreshToken: 'rt-2', expiresAt: 1000 + 3_600_000 });
      return jsonResponse({ error: 'refresh_token_reused' }, 400);
    };
    const auth = new SubscriptionAuth(PLAN, store, { fetch, now: () => 1000 });
    await auth.ensureFresh();
    expect(auth.headers()).toEqual({ authorization: 'Bearer at-2' });
    expect(await store.get('myplan')).toMatchObject({ accessToken: 'at-2', refreshToken: 'rt-2' });
  });

  it('revokes the refresh token at the provider', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({})]);
    await revokeTokens(OAUTH, { accessToken: ACCESS, refreshToken: REFRESH }, fetch);
    expect(calls[0]?.url).toBe(OAUTH.revokeUrl);
    expect(form(calls[0]?.init?.body)).toMatchObject({ token: REFRESH, token_type_hint: 'refresh_token' });
  });

  it('keychain store: the secret goes on stdin, never in argv; no keychain → refuse', async () => {
    const seen: Array<{ cmd: string; args: readonly string[]; stdin?: string }> = [];
    let saved = '';
    const run: CommandRunner = async (cmd, args, stdin) => {
      seen.push({ cmd, args, ...(stdin !== undefined ? { stdin } : {}) });
      if (args[0] === '-i') saved = /-w (\S+)/.exec(stdin ?? '')?.[1] ?? '';
      return { code: 0, stdout: args[0] === 'find-generic-password' ? `${saved}\n` : '' };
    };
    const store = new KeychainTokenStore('darwin', run);
    await store.set('myplan', { accessToken: ACCESS, refreshToken: REFRESH });
    expect(await store.get('myplan')).toEqual({ accessToken: ACCESS, refreshToken: REFRESH });
    for (const call of seen) expect(call.args.join(' ')).not.toMatch(/SECRET|[A-Za-z0-9+/]{40,}/);
    expect(seen[0]?.cmd).toBe('security');

    const linux: Array<readonly string[]> = [];
    await new KeychainTokenStore(
      'linux',
      async (cmd, args) => (linux.push([cmd, ...args]), { code: 0, stdout: '' })
    ).delete('myplan');
    expect(linux[0]).toEqual(['secret-tool', 'clear', 'service', 'uas-subscription', 'account', 'myplan']);
    await expect(new KeychainTokenStore('win32', run).get('myplan')).rejects.toThrow(/No supported OS keychain/);
  });
});

describe('IN-015 quota: flat cost and fallback', () => {
  function setup(limit: { requests?: number }, planResponses: Response[]) {
    const store = new MemoryTokenStore();
    void store.set('myplan', { accessToken: ACCESS });
    const { fetch, calls } = mockFetch(planResponses);
    const auth = new SubscriptionAuth(PLAN, store);
    const plan = new SubscriptionProvider(
      new OpenAIAdapter({ auth, baseUrl: 'https://llm.example/v1', fetch }),
      auth,
      new PlanQuota({ ...limit, windowMs: 5 * 3_600_000 })
    );
    const localCalls: string[] = [];
    const local: ProviderAdapter = {
      id: 'local',
      name: 'Local',
      listModels: async () => [],
      chat: async (r) => (
        localCalls.push(r.model),
        {
          model: r.model,
          content: [{ type: 'text', text: 'local answer' }],
          stopReason: 'end',
          usage: { inputTokens: 1, outputTokens: 1 },
        }
      ),
      chatStream: async function* () {},
    };
    const router = new ModelRouter({
      rules: [{ match: 'plan-', provider: 'myplan', fallback: [{ provider: 'local', model: 'llama3.2:3b' }] }],
      prices: { 'plan-model': { inputPerMTokens: 100, outputPerMTokens: 100 } },
    })
      .register(plan)
      .register(local);
    return { router, calls, localCalls, plan };
  }

  it('counts plan use as quota ($0), then falls back when the limit is reached', async () => {
    const { router, calls, localCalls, plan } = setup({ requests: 1 }, [completion('plan answer')]);
    const first = await router.chat(req('plan-model'));
    expect(first.content).toEqual([{ type: 'text', text: 'plan answer' }]);
    expect(calls[0]?.init?.headers?.authorization).toBe(`Bearer ${ACCESS}`);
    expect(router.costs[0]).toMatchObject({ provider: 'myplan', costUsd: 0 }); // flat, despite the price table
    expect(plan.quota.status()).toMatchObject({ exhausted: true, requestsLeft: 0 });

    const second = await router.chat(req('plan-model'));
    expect(second.content).toEqual([{ type: 'text', text: 'local answer' }]);
    expect(localCalls).toEqual(['llama3.2:3b']);
    expect(calls).toHaveLength(1); // the plan was not called again
    expect(JSON.stringify(router.costs)).not.toContain(ACCESS);
  });

  it('a provider 429 marks the plan exhausted and later calls fall back at once', async () => {
    const { router, calls, localCalls, plan } = setup({}, [jsonResponse({ error: { message: 'limit' } }, 429)]);
    expect((await router.chat(req('plan-model'))).content).toEqual([{ type: 'text', text: 'local answer' }]);
    expect(plan.quota.status().exhausted).toBe(true);
    await router.chat(req('plan-model'));
    expect(calls).toHaveLength(1);
    expect(localCalls).toHaveLength(2);
  });
});

describe('IN-015 CLI', () => {
  it('uas auth list / login (gate) / logout', async () => {
    const store = new MemoryTokenStore();
    const config = UasConfigSchema.parse({
      subscriptions: {
        myplan: {
          baseUrl: 'https://llm.example/v1',
          method: 'device-code',
          clientId: 'c',
          tokenUrl: 'https://auth.example/token',
          deviceUrl: 'https://auth.example/device',
          terms: 'allowed',
        },
      },
    });
    await store.set('myplan', { accessToken: ACCESS });
    const out: string[] = [];
    const err: string[] = [];
    const ctx = {
      cwd: '/',
      config,
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      tokenStore: store,
    };
    const cli = createCli();

    expect(await cli.execute('auth', ['list'], ctx)).toBe(0);
    expect(out.find((l) => l.startsWith('claude'))).toMatch(/disabled \(terms forbidden\)/);
    expect(out.find((l) => l.startsWith('myplan'))).toMatch(/signed in$/);

    expect(await cli.execute('auth', ['login', 'claude'], ctx)).toBe(1);
    expect(err.at(-1)).toMatch(/Claude plan.*disabled/);

    expect(await cli.execute('auth', ['logout', 'myplan'], ctx)).toBe(0); // no revokeUrl: local delete only
    expect(await store.get('myplan')).toBeUndefined();
    expect([...out, ...err].join('\n')).not.toContain(ACCESS);
  });
});

describe('Phase 7d plan notes', () => {
  const plan = (id: string) => BUILTIN_SUBSCRIPTIONS.find((adapter) => adapter.id === id)!;

  it('locks Claude by terms, and Gemini/Copilot until terms are checked; ChatGPT is open', () => {
    expect(plan('claude').terms).toBe('forbidden');
    expect(plan('claude').termsNote).toContain("Anthropic's terms do not allow");
    expect(plan('chatgpt').terms).toBe('allowed');
    expect(disabledReason(plan('chatgpt'))).toBeUndefined();
    expect(plan('chatgpt').termsNote).toContain('Sign in with ChatGPT');
    expect(plan('gemini-plan').terms).toBe('unconfirmed');
    expect(plan('gemini-plan').termsNote).toContain('approved coding-app partners');
    expect(plan('copilot').terms).toBe('allowed');
    expect(plan('copilot').termsNote).toContain('Copilot SDK');
  });
});
