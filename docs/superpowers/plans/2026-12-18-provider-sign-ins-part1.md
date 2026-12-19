# Provider sign-ins, Part 1 — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add the ChatGPT plan ("Sign in with ChatGPT", Responses API) and OpenRouter (key or sign-in) to UAS, and group every provider's ways by company in Settings and `uas provider list`.

**Architecture:** The existing sign-in core (`src/intelligence/providers/subscription.ts`) gets dynamic registration, an issued client id, and a key-exchange method. ChatGPT is a built-in plan that talks to a new Responses adapter. OpenRouter is a built-in metered provider whose key comes from the shell, `.env`, or the keychain. Plans and OpenRouter name their models `<id>/<model>`; the router sends that prefix to the provider and the provider strips it.

**Tech Stack:** TypeScript (strict, `exactOptionalPropertyTypes`), Node 20+ `fetch` and `node:http`, Vitest, React (dashboard), no new dependencies.

**Spec:** `docs/superpowers/specs/2026-12-18-provider-sign-ins-design.md` (Part 1).

## Global Constraints

- Nothing is on by default. Signing in never turns a provider on.
- Keys and tokens never go to `config.json`, logs, API responses, error messages, or the audit log. Auth objects hide secrets in `toJSON` and `inspect`.
- Keys from sign-in: OS keychain by default, `~/.uas/.env` (mode 0600, existing `writeEnvValue`) with `--save-to env`. UAS reads shell/`.env` first, then the keychain. Never two copies (D2).
- A plan at its limit stops and links to the provider's usage page. UAS never switches provider by itself (D3).
- Keychain ids match `/^[a-z0-9][a-z0-9_-]{0,63}$/`: use `chatgpt-client`, never `chatgpt:client`.
- ChatGPT requests: always `store: false` and `stream: true`; never `temperature`, `top_p`, `max_output_tokens`, `user`, `previous_response_id`.
- Loopback sign-in server: listens on `127.0.0.1` only, one request, closes after 5 minutes.
- No new npm dependencies.
- Git: each task ends with a commit command. Run it only when the user says to commit; otherwise list it for the user. No `Co-Authored-By`, `Claude-Session`, or "Generated with" lines.
- Run single test files with `npx vitest run <file>`. The full suite runs with `npx vitest run --testTimeout=30000` (this machine is slow under load).

## File map

| File | Change | Task |
|---|---|---|
| `src/security/token-store.ts` | `TokenSet.clientId` | 1 |
| `src/intelligence/providers/subscription.ts` | OAuth options, dynamic registration, key exchange, ChatGPT and OpenRouter entries, prefix in `SubscriptionProvider` | 1, 3, 5 |
| `src/intelligence/providers/openai-responses.ts` | **new** Responses adapter | 2 |
| `src/intelligence/providers/openai.ts` | export `safeParse`; `streamUsage` | 2, 4 |
| `src/intelligence/providers/prefix.ts` | **new** `withPrefix`, `bareModel` | 3 |
| `src/runtime/factory.ts` | ChatGPT endpoint, prefix rules, OpenRouter wiring | 3, 4 |
| `src/interop/api/subscriptions.ts` | pass the store to sign-in; sign-out note | 3, 5 |
| `src/control/cli/commands/auth.ts` | pass the store; `--save-to`; sign-out notes | 3, 5 |
| `src/control/cli/index.ts` | `CliContext.openUrl` test seam | 5 |
| `src/intelligence/providers/openrouter.ts` | **new** OpenRouter adapter | 4 |
| `src/intelligence/providers/interface.ts` | optional `price()` | 4 |
| `src/intelligence/providers/router.ts` | cost from `adapter.price()` | 4 |
| `src/runtime/provider-switches.ts` | `OPENROUTER_API_KEY` | 4 |
| `src/runtime/provider-settings.ts` | `/v1/key` check; skip key grants; `group`, `way`, `keychain` | 4, 5, 6 |
| `src/control/cli/commands/provider.ts` | grouped list | 6 |
| `dashboard/src/api/types.ts`, `dashboard/src/views/ProvidersView.tsx`, `dashboard/src/styles.css`, `dashboard/src/i18n/locales/*.json` | grouped view, OpenRouter buttons, note | 7 |
| `docs/guides/provider-sign-in.md` | user guide | 8 |

---

### Task 1: Sign-in core — dynamic registration and the issued client id

**Files:**
- Modify: `src/security/token-store.ts:12-17` (`TokenSet`)
- Modify: `src/intelligence/providers/subscription.ts` (`OAuthClient`, `SignInDeps`, `tokenRequest`, `signInPkce`, `signIn`, `refreshTokens`, `revokeTokens`, `SubscriptionAuth.ensureFresh`)
- Test: `tests/unit/subscription-signin.test.ts` (new)

**Interfaces:**
- Produces: `TokenSet.clientId?: string`; `OAuthClient.discoveryUrl?`, `callbackPath?`, `callbackHost?`, `extraParams?`, `registration?: 'dynamic'`; `SignInDeps.store?: TokenStore`; internal `waitForRedirect(oauth, state: string | undefined, deps, pageUrl)` (Task 5 reuses it); registration record in the keychain under `<id>-client` as `{ accessToken: hostId, clientId? }`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/subscription-signin.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import {
  refreshTokens,
  revokeTokens,
  signIn,
  SubscriptionAuth,
  type OAuthClient,
  type SubscriptionAdapter,
} from '../../src/intelligence/providers/subscription.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { jsonResponse, mockFetch } from './provider-mocks.js';

const form = (body: unknown): Record<string, string> => Object.fromEntries(new URLSearchParams(String(body)));

const OAUTH: OAuthClient = {
  clientId: 'dynamic_agent_client',
  authorizeUrl: 'https://auth.example/authorize',
  tokenUrl: 'https://auth.example/token',
  discoveryUrl: 'https://auth.example/.well-known/openid-configuration',
  scopes: ['openid', 'offline_access'],
  callbackPath: '/auth/callback',
  extraParams: { resource: 'https://api.example/v1' },
  registration: 'dynamic',
};
const PLAN: SubscriptionAdapter = {
  id: 'dyn',
  name: 'Dyn plan',
  method: 'oauth-pkce',
  terms: 'allowed',
  termsNote: '',
  oauth: OAUTH,
};

/** Plays the browser: records the sign-in page, then calls the loopback redirect. */
function browser(issued?: string): { pages: URL[]; openUrl: (url: string) => Promise<void> } {
  const pages: URL[] = [];
  return {
    pages,
    openUrl: async (url) => {
      const page = new URL(url);
      pages.push(page);
      const back = new URL(page.searchParams.get('redirect_uri')!);
      back.searchParams.set('code', 'the-code');
      back.searchParams.set('state', page.searchParams.get('state')!);
      if (issued !== undefined) back.searchParams.set('client_id', issued);
      await globalThis.fetch(back);
    },
  };
}

describe('dynamic registration (Sign in with ChatGPT style)', () => {
  it('first sign-in: registration client, host id, name hint; saves the issued client id', async () => {
    const store = new MemoryTokenStore();
    const { fetch, calls } = mockFetch([jsonResponse({ access_token: 'at', refresh_token: 'rt', expires_in: 3600 })]);
    const b = browser('oaiapp_123');
    const tokens = await signIn(PLAN, { fetch, store, openUrl: b.openUrl, now: () => 0 });

    const page = b.pages[0]!;
    expect(page.origin + page.pathname).toBe('https://auth.example/authorize');
    expect(Object.fromEntries(page.searchParams)).toMatchObject({
      response_type: 'code',
      client_id: 'dynamic_agent_client',
      agent_name_hint: 'UAS',
      code_challenge_method: 'S256',
      scope: 'openid offline_access',
      resource: 'https://api.example/v1',
    });
    const hostId = page.searchParams.get('ext_agent_host_id');
    expect(hostId).toMatch(/^urn:uuid:[0-9a-f-]{36}$/);
    expect(page.searchParams.get('nonce')).toBeTruthy();
    expect(page.searchParams.get('redirect_uri')).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/auth\/callback$/);

    expect(form(calls[0]?.init?.body)).toMatchObject({
      grant_type: 'authorization_code',
      client_id: 'oaiapp_123',
      code: 'the-code',
      resource: 'https://api.example/v1',
      redirect_uri: page.searchParams.get('redirect_uri'),
    });
    expect(tokens).toEqual({ accessToken: 'at', refreshToken: 'rt', expiresAt: 3_600_000, clientId: 'oaiapp_123' });
    expect(await store.get('dyn-client')).toEqual({ accessToken: hostId, clientId: 'oaiapp_123' });
  });

  it('later sign-in: the issued client id and the same host id, no name hint', async () => {
    const store = new MemoryTokenStore();
    const hostId = 'urn:uuid:11111111-2222-3333-4444-555555555555';
    await store.set('dyn-client', { accessToken: hostId, clientId: 'oaiapp_123' });
    const { fetch } = mockFetch([jsonResponse({ access_token: 'at2', refresh_token: 'rt2' })]);
    const b = browser('oaiapp_123');
    const tokens = await signIn(PLAN, { fetch, store, openUrl: b.openUrl });

    const params = b.pages[0]!.searchParams;
    expect(params.get('client_id')).toBe('oaiapp_123');
    expect(params.get('ext_agent_host_id')).toBe(hostId);
    expect(params.has('agent_name_hint')).toBe(false);
    expect(tokens.clientId).toBe('oaiapp_123');
  });

  it('refresh: issued client id and resource; the client id stays on rotation', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ access_token: 'new', refresh_token: 'rt-new', expires_in: 3600 })]);
    const fresh = await refreshTokens(
      OAUTH,
      { accessToken: 'old', refreshToken: 'rt', clientId: 'oaiapp_123' },
      fetch,
      0
    );
    expect(form(calls[0]?.init?.body)).toEqual({
      grant_type: 'refresh_token',
      refresh_token: 'rt',
      client_id: 'oaiapp_123',
      resource: 'https://api.example/v1',
    });
    expect(fresh).toEqual({ accessToken: 'new', refreshToken: 'rt-new', expiresAt: 3_600_000, clientId: 'oaiapp_123' });
  });

  it('revoke: finds the endpoint in the discovery document, sends the issued client id', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({ revocation_endpoint: 'https://auth.example/revoke' }),
      new Response('', { status: 200 }),
    ]);
    await revokeTokens(OAUTH, { accessToken: 'at', refreshToken: 'rt', clientId: 'oaiapp_123' }, fetch);
    expect(calls.map((c) => c.url)).toEqual([OAUTH.discoveryUrl, 'https://auth.example/revoke']);
    expect(form(calls[1]?.init?.body)).toEqual({
      token: 'rt',
      token_type_hint: 'refresh_token',
      client_id: 'oaiapp_123',
    });
  });

  it('a reused refresh token deletes the tokens; a bad client also drops the issued client id', async () => {
    const store = new MemoryTokenStore();
    await store.set('dyn-client', { accessToken: 'urn:uuid:x', clientId: 'oaiapp_123' });
    await store.set('dyn', { accessToken: 'at', refreshToken: 'rt', expiresAt: 0, clientId: 'oaiapp_123' });
    const reused = mockFetch([jsonResponse({ error: 'refresh_token_reused' }, 400)]);
    await expect(
      new SubscriptionAuth(PLAN, store, { fetch: reused.fetch, now: () => 1000 }).ensureFresh()
    ).rejects.toThrow(/Run: uas auth login dyn/);
    expect(await store.get('dyn')).toBeUndefined();
    expect((await store.get('dyn-client'))?.clientId).toBe('oaiapp_123');

    await store.set('dyn', { accessToken: 'at', refreshToken: 'rt', expiresAt: 0, clientId: 'oaiapp_123' });
    const bad = mockFetch([jsonResponse({ error: 'invalid_client' }, 401)]);
    await expect(
      new SubscriptionAuth(PLAN, store, { fetch: bad.fetch, now: () => 1000 }).ensureFresh()
    ).rejects.toThrow(/invalid_client/);
    expect(await store.get('dyn')).toBeUndefined();
    expect(await store.get('dyn-client')).toEqual({ accessToken: 'urn:uuid:x' });
  });
});
```

- [ ] **Step 2: Run the test to see it fail**

Run: `npx vitest run tests/unit/subscription-signin.test.ts`
Expected: FAIL. TypeScript errors in the test (`discoveryUrl`, `callbackPath`, `store`, `clientId` do not exist) or the wrong redirect path.

- [ ] **Step 3: Add `clientId` to `TokenSet`**

In `src/security/token-store.ts`, replace the `TokenSet` interface:

```ts
export interface TokenSet {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Epoch milliseconds. Unknown → treated as not expiring. */
  readonly expiresAt?: number;
  /** The client id the provider issued (dynamic registration). Refresh and revoke use it. */
  readonly clientId?: string;
}
```

- [ ] **Step 4: Extend `OAuthClient` and `SignInDeps`**

In `src/intelligence/providers/subscription.ts`, change the crypto import to:

```ts
import { createHash, randomBytes, randomUUID } from 'node:crypto';
```

Replace the `OAuthClient` interface:

```ts
/** A registered OAuth client of the provider (public client: no secret). */
export interface OAuthClient {
  readonly clientId: string;
  readonly tokenUrl: string;
  /** Needed for `oauth-pkce` and `key-exchange`. */
  readonly authorizeUrl?: string;
  /** Needed for `device-code`. */
  readonly deviceUrl?: string;
  /** RFC 7009 revocation endpoint (optional). */
  readonly revokeUrl?: string;
  /** OpenID discovery document; its `revocation_endpoint` is used when `revokeUrl` is not set. */
  readonly discoveryUrl?: string;
  readonly scopes?: readonly string[];
  /** Loopback redirect path. Default `/callback`. */
  readonly callbackPath?: string;
  /** Host name in the redirect URI. The server always listens on 127.0.0.1. Default `127.0.0.1`. */
  readonly callbackHost?: string;
  /** Added to the sign-in page URL and to the token and refresh forms (e.g. `resource`). Key exchange: page URL only. */
  readonly extraParams?: Readonly<Record<string, string>>;
  /**
   * `dynamic`: the app registers itself at the first sign-in (OpenAI "Sign in with ChatGPT").
   * `clientId` is then the registration client; the provider issues the real one in the redirect.
   */
  readonly registration?: 'dynamic';
}
```

In `SignInDeps`, add after `timeoutMs`:

```ts
  /** Keychain for a dynamic registration (record `<id>-client`). Needed when `oauth.registration` is `dynamic`. */
  readonly store?: TokenStore;
```

- [ ] **Step 5: Keep the client id in `tokenRequest`**

In `tokenRequest`, replace the `return { ... }` with:

```ts
  return {
    accessToken: access,
    ...(refresh !== undefined ? { refreshToken: refresh } : {}),
    ...(expiresIn !== undefined ? { expiresAt: now + expiresIn * 1000 } : {}),
    ...(previous?.clientId !== undefined ? { clientId: previous.clientId } : {}),
  };
```

- [ ] **Step 6: Replace `signInPkce` with a shared loopback helper and the new PKCE flow**

Replace the whole `signInPkce` function (its `/** RFC 7636 ... */` comment through its closing brace) with:

```ts
/** A dynamic registration: the host id made once per machine, and the client id the provider issued. */
interface Registration {
  readonly hostId: string;
  readonly clientId?: string;
}

/**
 * One-shot loopback server (RFC 8252). Opens the sign-in page and returns the redirect's query.
 * `state` undefined: not checked (key exchange, where PKCE already binds the code to this sign-in).
 */
function waitForRedirect(
  oauth: OAuthClient,
  state: string | undefined,
  deps: SignInDeps,
  pageUrl: (redirectUri: string) => string
): Promise<{ query: URLSearchParams; redirectUri: string }> {
  const path = oauth.callbackPath ?? '/callback';
  return new Promise((resolve, reject) => {
    let redirectUri = '';
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', 'http://127.0.0.1');
      if (url.pathname !== path) {
        res.writeHead(404).end();
        return;
      }
      const ok =
        url.searchParams.get('code') !== null && (state === undefined || url.searchParams.get('state') === state);
      res
        .writeHead(ok ? 200 : 400, { 'content-type': 'text/plain' })
        .end(ok ? 'Signed in to UAS. You can close this tab.' : 'Sign-in failed. You can close this tab.');
      clearTimeout(timer);
      server.close();
      if (ok) resolve({ query: url.searchParams, redirectUri });
      else reject(new OAuthError(url.searchParams.get('error') ?? 'state_mismatch'));
    });
    const timer = setTimeout(
      () => {
        server.close();
        reject(new OAuthError('timeout', 'no sign-in redirect came back'));
      },
      deps.timeoutMs ?? 5 * 60_000
    );
    const onAbort = (): void => {
      clearTimeout(timer);
      server.close();
      reject(cancelled());
    };
    if (deps.signal?.aborted === true) onAbort();
    else deps.signal?.addEventListener('abort', onAbort, { once: true });
    server.on('close', () => deps.signal?.removeEventListener('abort', onAbort));
    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const port = (server.address() as AddressInfo).port;
      redirectUri = `http://${oauth.callbackHost ?? '127.0.0.1'}:${port}${path}`;
      Promise.resolve(deps.openUrl?.(pageUrl(redirectUri))).catch(reject);
    });
  });
}

/** RFC 7636 authorization code + PKCE through the loopback redirect. */
export async function signInPkce(
  oauth: OAuthClient,
  deps: SignInDeps = {},
  registration?: Registration
): Promise<TokenSet> {
  const fetch = deps.fetch ?? defaultFetch;
  const now = deps.now ?? Date.now;
  const authorizeUrl = oauth.authorizeUrl;
  if (authorizeUrl === undefined) throw new Error('PKCE sign-in needs "authorizeUrl"');
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const state = base64url(randomBytes(16));
  const scopes = oauth.scopes ?? [];
  const extra = oauth.extraParams ?? {};

  const { query, redirectUri } = await waitForRedirect(oauth, state, deps, (redirectUri) => {
    const url = new URL(authorizeUrl);
    const params: Record<string, string> = {
      response_type: 'code',
      client_id: registration?.clientId ?? oauth.clientId,
      redirect_uri: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      state,
      ...(scopes.length > 0 ? { scope: scopes.join(' ') } : {}),
      ...(scopes.includes('openid') ? { nonce: base64url(randomBytes(16)) } : {}),
      ...(registration !== undefined ? { ext_agent_host_id: registration.hostId } : {}),
      ...(registration !== undefined && registration.clientId === undefined ? { agent_name_hint: 'UAS' } : {}),
      ...extra,
    };
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url.toString();
  });

  // A dynamic registration gets the issued client id in the redirect.
  const clientId = registration === undefined ? oauth.clientId : (query.get('client_id') ?? registration.clientId);
  if (clientId === undefined) throw new OAuthError('invalid_response', 'the sign-in redirect has no client_id');
  const form = {
    grant_type: 'authorization_code',
    code: query.get('code') ?? '',
    redirect_uri: redirectUri,
    client_id: clientId,
    code_verifier: verifier,
    ...extra,
  };
  const tokens = await tokenRequest(fetch, oauth.tokenUrl, form, now(), undefined, deps.signal);
  return registration === undefined ? tokens : { ...tokens, clientId };
}

const registrationId = (id: string): string => `${id}-client`;

// ponytail: the keychain stores TokenSets, so a registration rides in one (host id in `accessToken`).
// Give TokenStore a second record type if another kind of record ever needs saving.
async function readRegistration(store: TokenStore, id: string): Promise<Registration | undefined> {
  const saved = await store.get(registrationId(id));
  if (saved === undefined) return undefined;
  return { hostId: saved.accessToken, ...(saved.clientId !== undefined ? { clientId: saved.clientId } : {}) };
}

function saveRegistration(store: TokenStore, id: string, registration: Registration): Promise<void> {
  const { hostId, clientId } = registration;
  return store.set(registrationId(id), { accessToken: hostId, ...(clientId !== undefined ? { clientId } : {}) });
}

/** Dynamic registration: this machine's host id (made once, kept forever) and the issued client id. */
async function signInDynamic(adapter: SubscriptionAdapter, oauth: OAuthClient, deps: SignInDeps): Promise<TokenSet> {
  const store = deps.store;
  if (store === undefined) throw new Error(`${adapter.name}: sign-in needs the OS keychain`);
  let registration = await readRegistration(store, adapter.id);
  if (registration === undefined) {
    registration = { hostId: `urn:uuid:${randomUUID()}` };
    await saveRegistration(store, adapter.id, registration);
  }
  try {
    const tokens = await signInPkce(oauth, deps, registration);
    if (tokens.clientId !== undefined && tokens.clientId !== registration.clientId) {
      await saveRegistration(store, adapter.id, { hostId: registration.hostId, clientId: tokens.clientId });
    }
    return tokens;
  } catch (err) {
    // The issued client id is no longer valid: register again at the next sign-in.
    if (err instanceof OAuthError && err.code === 'invalid_client') {
      await saveRegistration(store, adapter.id, { hostId: registration.hostId });
    }
    throw err;
  }
}
```

(`cancelled`, `base64url`, `createServer`, `AddressInfo` and `OAuthError` already exist in this file.)

- [ ] **Step 7: Route `signIn` to the dynamic flow**

Replace the `signIn` function with:

```ts
/** Sign in with the adapter's method. Refuses a disabled adapter. */
export function signIn(adapter: SubscriptionAdapter, deps: SignInDeps = {}): Promise<TokenSet> {
  const reason = disabledReason(adapter);
  const oauth = adapter.oauth;
  if (reason !== undefined || oauth === undefined) {
    return Promise.reject(new Error(`${adapter.name}: ${reason ?? 'disabled'}`));
  }
  if (adapter.method === 'device-code') return signInDeviceCode(oauth, deps);
  return oauth.registration === 'dynamic' ? signInDynamic(adapter, oauth, deps) : signInPkce(oauth, deps);
}
```

- [ ] **Step 8: Refresh and revoke with the issued client id**

Replace `refreshTokens` and `revokeTokens` with:

```ts
/** RFC 6749 §6 refresh. Keeps the old refresh token when the server does not rotate it. */
export function refreshTokens(oauth: OAuthClient, tokens: TokenSet, fetch: FetchFn, now: number): Promise<TokenSet> {
  if (tokens.refreshToken === undefined) return Promise.reject(new OAuthError('invalid_grant', 'no refresh token'));
  const form = {
    grant_type: 'refresh_token',
    refresh_token: tokens.refreshToken,
    client_id: tokens.clientId ?? oauth.clientId,
    ...oauth.extraParams,
  };
  return tokenRequest(fetch, oauth.tokenUrl, form, now, tokens);
}

async function revocationEndpoint(fetch: FetchFn, discoveryUrl: string): Promise<string | undefined> {
  const res = await fetch(discoveryUrl, { headers: { accept: 'application/json' } });
  if (!res.ok) throw new OAuthError(`HTTP ${res.status}`, 'no discovery document');
  const doc = (await res.json().catch(() => ({}))) as { revocation_endpoint?: unknown };
  return typeof doc.revocation_endpoint === 'string' ? doc.revocation_endpoint : undefined;
}

/** RFC 7009 revocation (refresh token first: revoking it ends the whole grant). No endpoint → no-op. */
export async function revokeTokens(oauth: OAuthClient | undefined, tokens: TokenSet, fetch: FetchFn): Promise<void> {
  if (oauth === undefined) return;
  const url =
    oauth.revokeUrl ?? (oauth.discoveryUrl !== undefined ? await revocationEndpoint(fetch, oauth.discoveryUrl) : undefined);
  if (url === undefined) return;
  const [token, hint] =
    tokens.refreshToken !== undefined ? [tokens.refreshToken, 'refresh_token'] : [tokens.accessToken, 'access_token'];
  await postForm(fetch, url, { token, token_type_hint: hint, client_id: tokens.clientId ?? oauth.clientId });
}
```

- [ ] **Step 9: Delete a dead grant in `ensureFresh`**

In `SubscriptionAuth.ensureFresh`, replace the `catch (err) { ... }` block with:

```ts
    } catch (err) {
      this.tokens = undefined;
      const code = err instanceof OAuthError ? err.code : '';
      // A dead grant: delete it, so the next call asks for sign-in instead of failing the same way.
      if (code === 'invalid_grant' || code === 'refresh_token_reused' || code === 'invalid_client') {
        await this.store.delete(this.adapter.id).catch(() => undefined);
      }
      if (code === 'invalid_client') {
        const registration = await readRegistration(this.store, this.adapter.id).catch(() => undefined);
        if (registration !== undefined) await saveRegistration(this.store, this.adapter.id, { hostId: registration.hostId });
      }
      const why = err instanceof OAuthError ? err.message : 'refresh failed';
      throw new Error(`${this.adapter.name}: sign-in expired (${why}). Run: uas auth login ${this.adapter.id}`);
    }
```

- [ ] **Step 10: Run the new test and the old sign-in tests**

Run: `npx vitest run tests/unit/subscription-signin.test.ts tests/unit/provider-subscription.test.ts tests/unit/subscription-sessions.test.ts`
Expected: PASS (all). The old PKCE test still passes: its client has no `registration`, its scopes have no `openid`, and it has no `extraParams`, so its page URL and token form do not change.

- [ ] **Step 11: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 12: Commit**

```bash
git add src/security/token-store.ts src/intelligence/providers/subscription.ts tests/unit/subscription-signin.test.ts
git commit -m "feat(auth): dynamic OAuth registration with issued client id, discovery revoke"
```

---

### Task 2: Responses adapter for the ChatGPT plan

**Files:**
- Create: `src/intelligence/providers/openai-responses.ts`
- Modify: `src/intelligence/providers/openai.ts` (export `safeParse`)
- Test: `tests/unit/provider-openai-responses.test.ts` (new)

**Interfaces:**
- Consumes: `ProviderAuth` (`headers()`), `sseFrames`, `toProviderError`, `toProviderErrorFromUnknown`, `callSignal`, `readJson`, `detectProfile`, `apiRoot`, `DEFAULT_BASE_URL`, `safeParse`.
- Produces: `class OpenAIResponsesAdapter implements ProviderAdapter` with `constructor(options: { auth: ProviderAuth; baseUrl?: string; fetch?: FetchFn; timeoutMs?: number })`; `toResponsesInput(messages)`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/provider-openai-responses.test.ts`:

```ts
import { describe, expect, it } from 'vitest';
import { ApiKeyAuth } from '../../src/intelligence/providers/auth.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { OpenAIResponsesAdapter } from '../../src/intelligence/providers/openai-responses.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const sse = (...events: Array<Record<string, unknown>>): Response =>
  sseResponse(events.map((e) => `event: ${String(e['type'])}\ndata: ${JSON.stringify(e)}`));
const COMPLETED = { type: 'response.completed', response: { id: 'resp_1', usage: { input_tokens: 7, output_tokens: 3 } } };
const adapter = (fetch: FetchFn): OpenAIResponsesAdapter =>
  new OpenAIResponsesAdapter({ auth: new ApiKeyAuth('plan-token'), fetch });
const ask: ChatRequest = { model: 'gpt-5.5', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] };

async function collect(stream: AsyncIterable<StreamEvent>): Promise<StreamEvent[]> {
  const out: StreamEvent[] = [];
  for await (const event of stream) out.push(event);
  return out;
}

describe('OpenAI Responses adapter (ChatGPT plan)', () => {
  it('maps every message kind and tools; store:false, stream:true; never the banned fields', async () => {
    const { fetch, calls } = mockFetch([sse(COMPLETED)]);
    await adapter(fetch).chat({
      model: 'gpt-5.5',
      temperature: 0.2,
      maxTokens: 100,
      stopSequences: ['END'],
      tools: [{ name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
      messages: [
        { role: 'system', content: [{ type: 'text', text: 'Be brief.' }] },
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Look' },
            { type: 'image', url: 'data:image/png;base64,AAAA', mimeType: 'image/png' },
          ],
        },
        {
          role: 'assistant',
          content: [
            { type: 'text', text: 'Reading.' },
            { type: 'toolCall', id: 'call_1', name: 'read_file', input: { path: 'a.ts' } },
          ],
        },
        { role: 'tool', content: [{ type: 'toolResult', toolCallId: 'call_1', content: 'file text' }] },
      ],
    });
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/responses');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer plan-token');
    expect(callBody(calls[0]!)).toEqual({
      model: 'gpt-5.5',
      instructions: 'Be brief.',
      input: [
        {
          type: 'message',
          role: 'user',
          content: [
            { type: 'input_text', text: 'Look' },
            { type: 'input_image', image_url: 'data:image/png;base64,AAAA' },
          ],
        },
        { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Reading.' }] },
        { type: 'function_call', call_id: 'call_1', name: 'read_file', arguments: '{"path":"a.ts"}' },
        { type: 'function_call_output', call_id: 'call_1', output: 'file text' },
      ],
      tools: [{ type: 'function', name: 'read_file', description: 'Read a file', parameters: { type: 'object' } }],
      store: false,
      stream: true,
    });
  });

  it('streams text and two tool calls; usage comes from response.completed', async () => {
    const { fetch } = mockFetch([
      sse(
        { type: 'response.output_text.delta', delta: 'Hel' },
        { type: 'response.output_text.delta', delta: 'lo' },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', id: 'fc_1', call_id: 'call_a', name: 'read_file' },
        },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '{"path":' },
        { type: 'response.function_call_arguments.delta', item_id: 'fc_1', delta: '"a.ts"}' },
        {
          type: 'response.output_item.added',
          item: { type: 'function_call', id: 'fc_2', call_id: 'call_b', name: 'list_dir' },
        },
        { type: 'response.function_call_arguments.done', item_id: 'fc_2', arguments: '{"dir":"src"}' },
        COMPLETED
      ),
    ]);
    const events = await collect(adapter(fetch).chatStream(ask));
    expect(events.slice(0, 2)).toEqual([
      { type: 'textDelta', text: 'Hel' },
      { type: 'textDelta', text: 'lo' },
    ]);
    expect(events).toContainEqual({ type: 'toolCallStart', id: 'call_a', name: 'read_file' });
    expect(events).toContainEqual({ type: 'toolCallDelta', id: 'call_a', inputJsonDelta: '{"path":' });
    expect(events.at(-1)).toEqual({
      type: 'done',
      response: {
        model: 'gpt-5.5',
        content: [
          { type: 'text', text: 'Hello' },
          { type: 'toolCall', id: 'call_a', name: 'read_file', input: { path: 'a.ts' } },
          { type: 'toolCall', id: 'call_b', name: 'list_dir', input: { dir: 'src' } },
        ],
        stopReason: 'toolCall',
        usage: { inputTokens: 7, outputTokens: 3 },
        raw: { id: 'resp_1' },
      },
    });
  });

  it('maps incomplete, failed, error events and a cut stream', async () => {
    const last = async (...events: Array<Record<string, unknown>>): Promise<StreamEvent | undefined> =>
      (await collect(adapter(mockFetch([sse(...events)]).fetch).chatStream(ask))).at(-1);
    expect(
      await last({
        type: 'response.incomplete',
        response: { incomplete_details: { reason: 'max_output_tokens' }, usage: { input_tokens: 1, output_tokens: 2 } },
      })
    ).toMatchObject({ type: 'done', response: { stopReason: 'maxTokens', usage: { inputTokens: 1, outputTokens: 2 } } });
    expect(
      await last({
        type: 'response.failed',
        response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'x' } },
      })
    ).toMatchObject({
      type: 'error',
      error: { code: 'rateLimit', message: expect.stringContaining('https://chatgpt.com/settings/usage') },
    });
    expect(await last({ type: 'error', code: 'server_error', message: 'boom' })).toMatchObject({
      type: 'error',
      error: { code: 'server', message: 'boom (server_error)' },
    });
    expect(await last({ type: 'response.output_text.delta', delta: 'cut' })).toMatchObject({
      type: 'error',
      error: { code: 'network' },
    });
  });

  it.each([
    [
      429,
      'subscription_sharing_usage_limit_exceeded',
      'rateLimit',
      false,
      'ChatGPT plan limit reached. See https://chatgpt.com/settings/usage (HTTP 429, subscription_sharing_usage_limit_exceeded, req_9)',
    ],
    [
      503,
      'subscription_sharing_usage_unavailable',
      'server',
      true,
      'ChatGPT usage check failed. Try again later. (HTTP 503, subscription_sharing_usage_unavailable, req_9)',
    ],
    [
      403,
      'subscription_sharing_user_not_eligible',
      'auth',
      false,
      'This ChatGPT account cannot use its plan in other apps. (HTTP 403, subscription_sharing_user_not_eligible, req_9)',
    ],
  ])('HTTP %i %s → %s', async (status, code, uasCode, retryable, message) => {
    const res = new Response(JSON.stringify({ error: { code, message: 'server text' } }), {
      status,
      headers: { 'content-type': 'application/json', 'x-request-id': 'req_9' },
    });
    await expect(adapter(mockFetch([res]).fetch).chat(ask)).rejects.toEqual({ code: uasCode, retryable, message });
  });

  it('lists models with display names, hides non-list ones, keeps the server order', async () => {
    const { fetch, calls } = mockFetch([
      jsonResponse({
        data: [
          { id: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list' },
          { id: 'internal', display_name: 'Hidden', visibility: 'hide' },
          { id: 'gpt-5.5-mini', display_name: 'GPT-5.5 mini', visibility: 'list' },
        ],
      }),
    ]);
    const models = await adapter(fetch).listModels();
    expect(calls[0]?.url).toBe('https://api.openai.com/v1/models');
    expect(models.map((m) => [m.id, m.name])).toEqual([
      ['gpt-5.5', 'GPT-5.5'],
      ['gpt-5.5-mini', 'GPT-5.5 mini'],
    ]);
  });
});
```

- [ ] **Step 2: Run the test to see it fail**

Run: `npx vitest run tests/unit/provider-openai-responses.test.ts`
Expected: FAIL with "Failed to load url ../../src/intelligence/providers/openai-responses.js" (the module does not exist).

- [ ] **Step 3: Export `safeParse` from the OpenAI adapter**

In `src/intelligence/providers/openai.ts`, change `function safeParse(json: string)` to:

```ts
export function safeParse(json: string): Record<string, unknown> {
```

- [ ] **Step 4: Write the adapter**

Create `src/intelligence/providers/openai-responses.ts`:

```ts
/**
 * UAS — OpenAI Responses API adapter for the ChatGPT plan ("Sign in with ChatGPT").
 *
 * `POST /v1/responses` with the plan's access token. Plan rules (developers.openai.com/siwc,
 * read 2026-12-18): always `store: false` and `stream: true`; never `temperature`, `top_p`,
 * `max_output_tokens`, `user` or `previous_response_id`; the system prompt goes in `instructions`.
 * `chat()` collects the stream.
 */
import type { ProviderAuth } from './auth.js';
import { detectProfile } from './capabilities.js';
import {
  callSignal,
  DEFAULT_TIMEOUT_MS,
  defaultFetch,
  readJson,
  sseFrames,
  toProviderError,
  toProviderErrorFromUnknown,
  type FetchFn,
} from './http.js';
import type {
  ChatMessage,
  ChatRequest,
  ChatResponse,
  ContentBlock,
  ModelInfo,
  ProviderAdapter,
  ProviderError,
  StreamEvent,
  UasId,
} from './interface.js';
import { apiRoot, DEFAULT_BASE_URL, safeParse } from './openai.js';

export interface OpenAIResponsesOptions {
  readonly auth: ProviderAuth;
  /** Default `https://api.openai.com`. */
  readonly baseUrl?: string;
  readonly fetch?: FetchFn;
  readonly timeoutMs?: number;
}

type InputItem = Record<string, unknown>;

interface ResponsesEvent {
  type: string;
  delta?: string;
  item_id?: string;
  arguments?: string;
  code?: string;
  message?: string;
  item?: { type?: string; id?: string; call_id?: string; name?: string; arguments?: string };
  response?: {
    id?: string;
    usage?: { input_tokens?: number; output_tokens?: number };
    incomplete_details?: { reason?: string };
    error?: { code?: string; message?: string };
  };
}

/** Plan errors with their own message (codes from OpenAI's errors page). */
const PLAN_ERRORS: Readonly<Record<string, Omit<ProviderError, 'raw'>>> = {
  subscription_sharing_usage_limit_exceeded: {
    code: 'rateLimit',
    retryable: false,
    message: 'ChatGPT plan limit reached. See https://chatgpt.com/settings/usage',
  },
  subscription_sharing_usage_unavailable: {
    code: 'server',
    retryable: true,
    message: 'ChatGPT usage check failed. Try again later.',
  },
  subscription_sharing_user_not_eligible: {
    code: 'auth',
    retryable: false,
    message: 'This ChatGPT account cannot use its plan in other apps.',
  },
};

/** ` (a, b)` from the parts that are set, or ''. */
function details(parts: readonly (string | null | undefined)[]): string {
  const list = parts.filter((p): p is string => typeof p === 'string' && p !== '');
  return list.length > 0 ? ` (${list.join(', ')})` : '';
}

async function httpError(res: Response): Promise<ProviderError> {
  const generic = await toProviderError(res.clone());
  const body = (await res.json().catch(() => ({}))) as { error?: { code?: unknown } };
  const code = typeof body.error?.code === 'string' ? body.error.code : '';
  const requestId = res.headers.get('x-request-id');
  const known = PLAN_ERRORS[code];
  return known !== undefined
    ? { ...known, message: `${known.message}${details([`HTTP ${res.status}`, code, requestId])}` }
    : { ...generic, message: `${generic.message}${details([code, requestId])}` };
}

function eventError(error: { code?: string; message?: string } | undefined): ProviderError {
  const code = error?.code ?? '';
  const known = PLAN_ERRORS[code];
  if (known !== undefined) return { ...known, message: `${known.message}${details([code])}` };
  return { code: 'server', retryable: false, message: `${error?.message ?? 'The response failed'}${details([code])}` };
}

/** UAS messages → Responses `instructions` (system text) + `input` items. */
export function toResponsesInput(messages: readonly ChatMessage[]): { instructions?: string; input: InputItem[] } {
  const system: string[] = [];
  const input: InputItem[] = [];
  for (const message of messages) {
    if (message.role === 'system') {
      for (const b of message.content) if (b.type === 'text') system.push(b.text);
    } else if (message.role === 'tool') {
      for (const b of message.content) {
        if (b.type === 'toolResult') input.push({ type: 'function_call_output', call_id: b.toolCallId, output: b.content });
      }
    } else if (message.role === 'assistant') {
      const text = message.content.map((b) => (b.type === 'text' ? b.text : '')).join('');
      if (text !== '') input.push({ type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] });
      for (const b of message.content) {
        if (b.type === 'toolCall') {
          input.push({ type: 'function_call', call_id: b.id, name: b.name, arguments: JSON.stringify(b.input) });
        }
      }
    } else {
      input.push({
        type: 'message',
        role: 'user',
        content: message.content.map((b) =>
          b.type === 'image'
            ? { type: 'input_image', image_url: b.url }
            : { type: 'input_text', text: b.type === 'text' ? b.text : JSON.stringify(b) }
        ),
      });
    }
  }
  return { ...(system.length > 0 ? { instructions: system.join('\n\n') } : {}), input };
}

export class OpenAIResponsesAdapter implements ProviderAdapter {
  readonly id = 'openai-responses';
  readonly name = 'OpenAI Responses';
  private readonly auth: ProviderAuth;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private readonly timeoutMs: number;
  private models: readonly ModelInfo[] = [];

  constructor(options: OpenAIResponsesOptions) {
    this.auth = options.auth;
    this.baseUrl = apiRoot(options.baseUrl ?? DEFAULT_BASE_URL);
    this.fetch = options.fetch ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  }

  async listModels(): Promise<readonly ModelInfo[]> {
    try {
      const res = await this.fetch(`${this.baseUrl}/v1/models`, {
        headers: this.auth.headers(),
        signal: AbortSignal.timeout(10_000),
      });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<{ data?: Array<{ id: string; display_name?: string; visibility?: string }> }>(res);
      this.models = (data.data ?? [])
        .filter((m) => m.visibility === undefined || m.visibility === 'list')
        .map((m) => {
          const profile = detectProfile('openai', m.id);
          return {
            id: m.id,
            name: m.display_name ?? m.id,
            capabilities: profile.capabilities,
            ...(profile.maxContextTokens !== undefined ? { maxContextTokens: profile.maxContextTokens } : {}),
          };
        });
    } catch {
      // Not signed in or offline: keep the last list.
    }
    return this.models;
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    for await (const event of this.chatStream(request)) {
      if (event.type === 'done') return event.response;
      if (event.type === 'error') throw event.error;
    }
    throw toProviderErrorFromUnknown(new Error('The ChatGPT stream gave no result'));
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    let res: Response;
    try {
      res = await this.fetch(`${this.baseUrl}/v1/responses`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'text/event-stream', ...this.auth.headers() },
        body: JSON.stringify(this.body(request)),
        signal: callSignal(request.signal, this.timeoutMs),
      });
    } catch (err) {
      yield { type: 'error', error: toProviderErrorFromUnknown(err) };
      return;
    }
    if (!res.ok) {
      yield { type: 'error', error: await httpError(res) };
      return;
    }
    if (res.body === null) {
      yield { type: 'error', error: { code: 'unknown', message: 'Empty stream body', retryable: false } };
      return;
    }

    let text = '';
    const calls = new Map<string, { id: UasId; name: string; json: string }>(); // by output item id
    for await (const frame of sseFrames(res.body)) {
      let event: ResponsesEvent;
      try {
        event = JSON.parse(frame.data) as ResponsesEvent;
      } catch {
        continue;
      }
      switch (event.type) {
        case 'response.output_text.delta':
          if (event.delta) {
            text += event.delta;
            yield { type: 'textDelta', text: event.delta };
          }
          break;
        case 'response.output_item.added':
          if (event.item?.type === 'function_call') {
            const call = { id: event.item.call_id ?? '', name: event.item.name ?? '', json: '' };
            calls.set(event.item.id ?? call.id, call);
            yield { type: 'toolCallStart', id: call.id, name: call.name };
          }
          break;
        case 'response.function_call_arguments.delta': {
          const call = calls.get(event.item_id ?? '');
          if (call !== undefined && event.delta) {
            call.json += event.delta;
            yield { type: 'toolCallDelta', id: call.id, inputJsonDelta: event.delta };
          }
          break;
        }
        case 'response.function_call_arguments.done': {
          const call = calls.get(event.item_id ?? '');
          if (call !== undefined && typeof event.arguments === 'string') call.json = event.arguments;
          break;
        }
        case 'response.output_item.done': {
          const call = calls.get(event.item?.id ?? '');
          if (call !== undefined && typeof event.item?.arguments === 'string') call.json = event.item.arguments;
          break;
        }
        case 'response.completed':
        case 'response.incomplete': {
          const content: ContentBlock[] = [];
          if (text !== '') content.push({ type: 'text', text });
          for (const call of calls.values()) {
            content.push({ type: 'toolCall', id: call.id, name: call.name, input: safeParse(call.json) });
          }
          const reason = event.response?.incomplete_details?.reason;
          const stopReason: ChatResponse['stopReason'] =
            event.type === 'response.incomplete'
              ? reason === 'content_filter'
                ? 'refusal'
                : 'maxTokens'
              : calls.size > 0
                ? 'toolCall'
                : 'end';
          const usage = {
            inputTokens: event.response?.usage?.input_tokens ?? 0,
            outputTokens: event.response?.usage?.output_tokens ?? 0,
          };
          yield {
            type: 'done',
            response: { model: request.model, content, stopReason, usage, raw: { id: event.response?.id ?? 'stream' } },
          };
          return;
        }
        case 'response.failed':
          yield { type: 'error', error: eventError(event.response?.error) };
          return;
        case 'error':
          yield {
            type: 'error',
            error: eventError({
              ...(event.code !== undefined ? { code: event.code } : {}),
              ...(event.message !== undefined ? { message: event.message } : {}),
            }),
          };
          return;
      }
    }
    yield {
      type: 'error',
      error: { code: 'network', message: 'The ChatGPT stream ended before the response was complete', retryable: true },
    };
  }

  private body(request: ChatRequest): Record<string, unknown> {
    const { instructions, input } = toResponsesInput(request.messages);
    return {
      model: request.model,
      ...(instructions !== undefined ? { instructions } : {}),
      input,
      ...(request.tools !== undefined && request.tools.length > 0
        ? {
            tools: request.tools.map((t) => ({
              type: 'function',
              name: t.name,
              description: t.description,
              parameters: t.parameters,
            })),
          }
        : {}),
      store: false,
      stream: true,
    };
  }
}
```

- [ ] **Step 5: Run the tests**

Run: `npx vitest run tests/unit/provider-openai-responses.test.ts tests/unit/provider-openai.test.ts`
Expected: PASS (all).

- [ ] **Step 6: Typecheck and lint**

Run: `npm run typecheck && npx eslint src/intelligence/providers/openai-responses.ts tests/unit/provider-openai-responses.test.ts`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add src/intelligence/providers/openai-responses.ts src/intelligence/providers/openai.ts tests/unit/provider-openai-responses.test.ts
git commit -m "feat(providers): OpenAI Responses adapter for the ChatGPT plan"
```

---

### Task 3: ChatGPT plan wiring and `<id>/<model>` routing

**Files:**
- Create: `src/intelligence/providers/prefix.ts`
- Modify: `src/intelligence/providers/subscription.ts` (ChatGPT entry; prefix in `SubscriptionProvider`)
- Modify: `src/runtime/factory.ts` (built-in plan endpoint, `openai-responses` api, prefix rules)
- Modify: `src/interop/api/subscriptions.ts` and `src/control/cli/commands/auth.ts` (pass `store` to `signIn`)
- Modify: `tests/unit/provider-subscription.test.ts` (ChatGPT is no longer locked)
- Test: `tests/unit/plan-routing.test.ts` (new)

**Interfaces:**
- Consumes: `OpenAIResponsesAdapter` (Task 2); `SignInDeps.store`, new `OAuthClient` fields (Task 1).
- Produces: `withPrefix(id, models): ModelInfo[]`, `bareModel(id, model): UasId` in `src/intelligence/providers/prefix.ts`; `PlanEntry.endpoint.api` gains `'openai-responses'`; a `prefixed: string[]` list in `buildProviderRouter` that makes one router rule `{ match: '<id>/', provider: '<id>' }` per provider (Task 4 adds OpenRouter to it).

- [ ] **Step 1: Write the failing test**

Create `tests/unit/plan-routing.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { BUILTIN_SUBSCRIPTIONS, disabledReason } from '../../src/intelligence/providers/subscription.js';
import { buildProviderRouter } from '../../src/runtime/factory.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { jsonResponse, sseResponse } from './provider-mocks.js';

const ask = (model: string): ChatRequest => ({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
const completed = (): Response =>
  sseResponse([
    `data: ${JSON.stringify({ type: 'response.output_text.delta', delta: 'hi' })}`,
    `data: ${JSON.stringify({ type: 'response.completed', response: { id: 'r', usage: { input_tokens: 1, output_tokens: 1 } } })}`,
  ]);
const chatCompletion = (): Response =>
  jsonResponse({
    id: 'c',
    model: 'gpt-5.5',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1, completion_tokens: 1 },
  });

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('ChatGPT plan', () => {
  it('is unlocked and uses OpenAI self-registration', () => {
    const chatgpt = BUILTIN_SUBSCRIPTIONS.find((p) => p.id === 'chatgpt')!;
    expect(disabledReason(chatgpt)).toBeUndefined();
    expect(chatgpt.oauth).toMatchObject({
      clientId: 'dynamic_agent_client',
      authorizeUrl: 'https://auth.openai.com/api/accounts/authorize',
      tokenUrl: 'https://auth.openai.com/api/accounts/oauth/token',
      discoveryUrl: 'https://auth.openai.com/.well-known/openid-configuration',
      callbackPath: '/auth/callback',
      extraParams: { resource: 'https://api.openai.com/v1' },
      registration: 'dynamic',
    });
    expect(chatgpt.oauth?.scopes).toEqual([
      'openid',
      'profile',
      'email',
      'offline_access',
      'resource.invoke',
      'chatgpt.tokens.use.direct',
    ]);
  });

  it('chatgpt/<model> goes to the plan with the bare model; a bare gpt-* still goes to the OpenAI key', async () => {
    vi.stubEnv('OPENAI_API_KEY', 'sk-test');
    const seen: Array<[string, unknown]> = [];
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string }) => {
      seen.push([url, (JSON.parse(init?.body ?? '{}') as { model?: unknown }).model]);
      return url.endsWith('/v1/responses') ? completed() : chatCompletion();
    });
    const store = new MemoryTokenStore();
    await store.set('chatgpt', { accessToken: 'plan-token', clientId: 'oaiapp_1' });
    const config = UasConfigSchema.parse({ providers: { chatgpt: { enabled: true }, openai: { enabled: true } } });
    const router = buildProviderRouter(config, undefined, { tokenStore: store });

    await router.chat(ask('chatgpt/gpt-5.5'));
    await router.chat(ask('gpt-5.5'));
    expect(seen).toEqual([
      ['https://api.openai.com/v1/responses', 'gpt-5.5'],
      ['https://api.openai.com/v1/chat/completions', 'gpt-5.5'],
    ]);
    expect(router.costs.map((c) => [c.provider, c.costUsd])).toEqual([
      ['chatgpt', 0],
      ['openai', 0],
    ]);
  });

  it('lists plan models with the chatgpt/ prefix', async () => {
    vi.stubGlobal('fetch', async () =>
      jsonResponse({ data: [{ id: 'gpt-5.5', display_name: 'GPT-5.5', visibility: 'list' }] })
    );
    const store = new MemoryTokenStore();
    await store.set('chatgpt', { accessToken: 'plan-token' });
    const config = UasConfigSchema.parse({ providers: { chatgpt: { enabled: true } } });
    const models = await buildProviderRouter(config, undefined, { tokenStore: store }).listModels();
    expect(models).toMatchObject([{ id: 'chatgpt/gpt-5.5', name: 'GPT-5.5', provider: 'chatgpt' }]);
  });
});
```

- [ ] **Step 2: Run the test to see it fail**

Run: `npx vitest run tests/unit/plan-routing.test.ts`
Expected: FAIL. `disabledReason(chatgpt)` is `'disabled: no OAuth client is set up'`, and the router has no `chatgpt` provider.

- [ ] **Step 3: Add the prefix helpers**

Create `src/intelligence/providers/prefix.ts`:

```ts
/** `<id>/<model>` names for plans and key-sign-in providers (`chatgpt/gpt-5.5`, `openrouter/x/y`). */
import type { ModelInfo, UasId } from './interface.js';

export function withPrefix(id: UasId, models: readonly ModelInfo[]): ModelInfo[] {
  return models.map((m) => ({ ...m, id: `${id}/${m.id}` }));
}

/** The model without the provider's own prefix. A bare name is kept: a user route may send one. */
export function bareModel(id: UasId, model: UasId): UasId {
  const prefix = `${id}/`;
  return model.startsWith(prefix) ? model.slice(prefix.length) : model;
}
```

- [ ] **Step 4: Unlock the ChatGPT entry**

In `src/intelligence/providers/subscription.ts`, add above `BUILTIN_SUBSCRIPTIONS`:

```ts
/** OpenAI "Sign in with ChatGPT" for open-source apps (developers.openai.com/siwc, read 2026-12-18). */
const CHATGPT_OAUTH: OAuthClient = {
  clientId: 'dynamic_agent_client',
  authorizeUrl: 'https://auth.openai.com/api/accounts/authorize',
  tokenUrl: 'https://auth.openai.com/api/accounts/oauth/token',
  discoveryUrl: 'https://auth.openai.com/.well-known/openid-configuration',
  scopes: ['openid', 'profile', 'email', 'offline_access', 'resource.invoke', 'chatgpt.tokens.use.direct'],
  callbackPath: '/auth/callback',
  extraParams: { resource: 'https://api.openai.com/v1' },
  registration: 'dynamic',
};
```

Replace the `chatgpt` entry in `BUILTIN_SUBSCRIPTIONS` with:

```ts
  {
    id: 'chatgpt',
    name: 'ChatGPT plan (Plus/Pro) · Codex',
    method: 'oauth-pkce',
    terms: 'allowed',
    termsNote: 'OpenAI allows open-source apps to use "Sign in with ChatGPT". Use counts against your ChatGPT plan.',
    oauth: CHATGPT_OAUTH,
  },
```

- [ ] **Step 5: Prefix in `SubscriptionProvider`**

In `subscription.ts`, add the import:

```ts
import { bareModel, withPrefix } from './prefix.js';
```

In `SubscriptionProvider`, replace `listModels`, `chat` and `chatStream` with:

```ts
  async listModels(): Promise<readonly ModelInfo[]> {
    await this.auth.ensureFresh().catch(() => undefined); // not signed in: the inner adapter's offline list
    return withPrefix(this.id, await this.inner.listModels());
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    await this.before();
    try {
      const response = await this.inner.chat({ ...request, model: bareModel(this.id, request.model) });
      this.quota.record(response.usage);
      return response;
    } catch (err) {
      if (isRateLimit(err)) this.quota.markExhausted();
      throw err;
    }
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    await this.before();
    for await (const event of this.inner.chatStream({ ...request, model: bareModel(this.id, request.model) })) {
      if (event.type === 'done') this.quota.record(event.response.usage);
      if (event.type === 'error' && isRateLimit(event.error)) this.quota.markExhausted();
      yield event;
    }
  }
```

Also fix the `SubscriptionProvider` class comment: replace "it fails fast with `rateLimit`, so the router falls back along the rule's `fallback` list (a local model, an API key, another plan)." with "it fails fast with `rateLimit` and stops (D3); only a `fallback` list the user wrote in a route is tried."

- [ ] **Step 6: Wire the plan endpoint and prefix rules in the factory**

In `src/runtime/factory.ts`, add the import next to the other provider imports:

```ts
import { OpenAIResponsesAdapter } from '../intelligence/providers/openai-responses.js';
```

Change `PlanEntry` and add the built-in endpoints below it:

```ts
export interface PlanEntry {
  readonly adapter: SubscriptionAdapter;
  readonly endpoint?: {
    readonly api: 'openai' | 'anthropic' | 'openai-responses';
    readonly baseUrl: string;
    readonly quota: QuotaLimit;
  };
}

/**
 * Built-in plans UAS can call. ponytail: the provider's own limit (HTTP 429) is the real stop;
 * the window only says when UAS tries again in this process.
 */
const BUILTIN_PLAN_ENDPOINTS: Readonly<Record<string, NonNullable<PlanEntry['endpoint']>>> = {
  chatgpt: { api: 'openai-responses', baseUrl: OPENAI_URL, quota: { windowMs: 5 * 3_600_000 } },
};
```

In `subscriptionPlans`, replace the last line (`return [...BUILTIN_SUBSCRIPTIONS.map((adapter) => ({ adapter })), ...configured];`) with:

```ts
  const builtins = BUILTIN_SUBSCRIPTIONS.map((adapter): PlanEntry => {
    const endpoint = BUILTIN_PLAN_ENDPOINTS[adapter.id];
    return endpoint !== undefined ? { adapter, endpoint } : { adapter };
  });
  return [...builtins, ...configured];
```

In `buildProviderRouter`, the router rules now need the plan list, so compute it first. Directly after `const on = ...`, add:

```ts
  // Plans also need an explicit switch and a usable official sign-in.
  const plans = subscriptionPlans(config).filter(
    (p) => p.endpoint !== undefined && disabledReason(p.adapter) === undefined && on(p.adapter.id)
  );
  // `<id>/<model>` goes to that provider (only the ones that are on).
  const prefixed = plans.map((p) => p.adapter.id);
```

Delete the old `plans` declaration (it sits after `customEndpoints`, with the same comment).

In the `rules` array, add the prefix rules right after the config routes, before the `claude-` rule:

```ts
      ...prefixed.map((id) => ({ match: `${id}/`, provider: id })),
```

In the plan registration loop, replace the `inner` expression with:

```ts
    const inner =
      endpoint.api === 'anthropic'
        ? new AnthropicAdapter({ auth, baseUrl: endpoint.baseUrl, fetch })
        : endpoint.api === 'openai-responses'
          ? new OpenAIResponsesAdapter({ auth, baseUrl: endpoint.baseUrl, fetch })
          : new OpenAIAdapter({ auth, baseUrl: endpoint.baseUrl, fetch });
```

Replace the comment above the plan loop with:

```ts
  // Plans: flat cost + quota. Models are `<plan>/<model>`; a user route can also send a bare
  // model to a plan. Token refresh goes to the provider's token URL, not through DLP (the
  // refresh token is a secret by design).
```

- [ ] **Step 7: Pass the keychain to sign-in (dynamic registration needs it)**

In `src/interop/api/subscriptions.ts`, in `run()`, change the start of the `signIn(adapter, {` options to:

```ts
        const tokens = await signIn(adapter, {
          fetch: this.fetch,
          store: this.store,
```

(Keep the other options as they are.)

In `src/control/cli/commands/auth.ts`, change `const tokens = await signIn(plan.adapter, {` to:

```ts
        const tokens = await signIn(plan.adapter, {
          store,
```

- [ ] **Step 8: Update the old tests that expected ChatGPT locked**

In `tests/unit/provider-subscription.test.ts`:

Replace the test `it('ships every built-in plan disabled, says why, and refuses sign-in', ...)` with:

```ts
  it('ships the plans without a usable sign-in disabled, says why, and refuses sign-in', async () => {
    for (const id of ['claude', 'gemini-plan', 'copilot']) {
      expect(disabledReason(BUILTIN_SUBSCRIPTIONS.find((p) => p.id === id)!)).toBeDefined();
    }
    await expect(signIn(BUILTIN_SUBSCRIPTIONS[0]!)).rejects.toThrow(/Claude plan.*disabled/);
  });
```

In the `IN-015 CLI` test, replace:

```ts
    expect(await cli.execute('auth', ['login', 'chatgpt'], ctx)).toBe(1);
    expect(err.at(-1)).toMatch(/ChatGPT plan.*disabled/);
```

with:

```ts
    expect(await cli.execute('auth', ['login', 'claude'], ctx)).toBe(1);
    expect(err.at(-1)).toMatch(/Claude plan.*disabled/);
```

In `describe('Phase 7d plan notes', ...)`, rename the test to `'locks Claude by terms, and Gemini/Copilot until terms are checked; ChatGPT is open'` and replace its 3 `chatgpt` lines with:

```ts
    expect(plan('chatgpt').terms).toBe('allowed');
    expect(disabledReason(plan('chatgpt'))).toBeUndefined();
    expect(plan('chatgpt').termsNote).toContain('Sign in with ChatGPT');
```

- [ ] **Step 9: Run the tests**

Run: `npx vitest run tests/unit/plan-routing.test.ts tests/unit/provider-subscription.test.ts tests/unit/subscription-sessions.test.ts tests/integration/provider-switches.test.ts tests/integration/provider-routing.test.ts`
Expected: PASS (all).

- [ ] **Step 10: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 11: Commit**

```bash
git add src/intelligence/providers/prefix.ts src/intelligence/providers/subscription.ts src/runtime/factory.ts src/interop/api/subscriptions.ts src/control/cli/commands/auth.ts tests/unit/plan-routing.test.ts tests/unit/provider-subscription.test.ts
git commit -m "feat(providers): ChatGPT plan via Sign in with ChatGPT; <id>/<model> routing"
```

---

### Task 4: OpenRouter provider (key from shell, `.env`, or keychain; counted cost)

**Files:**
- Create: `src/intelligence/providers/openrouter.ts`
- Modify: `src/intelligence/providers/interface.ts` (`ProviderAdapter.price?`)
- Modify: `src/intelligence/providers/router.ts` (`recordCost`)
- Modify: `src/intelligence/providers/openai.ts` (`streamUsage`; read `chunk.usage`)
- Modify: `src/runtime/provider-switches.ts` (`KEY_ENV`)
- Modify: `src/runtime/factory.ts` (endpoint, built-in id, residency, prefix rule, registration)
- Modify: `src/runtime/provider-settings.ts` (`modelListRequest` for OpenRouter)
- Test: `tests/unit/provider-openrouter.test.ts` (new)

**Interfaces:**
- Consumes: `withPrefix`, `bareModel` (Task 3); the `prefixed` list in `buildProviderRouter` (Task 3).
- Produces: `OPENROUTER_URL = 'https://openrouter.ai/api'`; `class OpenRouterAdapter` with `constructor({ key: () => Promise<string | undefined>; baseUrl?; fetch? })` and `price(model)`; `ProviderAdapter.price?(model)`; `OpenAIOptions.streamUsage?: boolean`; `KEY_ENV.openrouter = 'OPENROUTER_API_KEY'`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/provider-openrouter.test.ts`:

```ts
import { afterEach, describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest, StreamEvent } from '../../src/intelligence/providers/interface.js';
import { OpenRouterAdapter } from '../../src/intelligence/providers/openrouter.js';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import { buildProviderRouter } from '../../src/runtime/factory.js';
import { checkKey } from '../../src/runtime/provider-settings.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { callBody, jsonResponse, mockFetch, sseResponse } from './provider-mocks.js';

const models = (): Response =>
  jsonResponse({
    data: [
      {
        id: 'anthropic/claude-sonnet-4.5',
        name: 'Claude Sonnet 4.5',
        context_length: 200000,
        pricing: { prompt: '0.000003', completion: '0.000015' },
      },
      { id: 'openrouter/auto', name: 'Auto', pricing: { prompt: '-1', completion: '-1' } },
    ],
  });
const completion = (): Response =>
  jsonResponse({
    id: 'c1',
    model: 'x',
    choices: [{ message: { role: 'assistant', content: 'hi' }, finish_reason: 'stop' }],
    usage: { prompt_tokens: 1000, completion_tokens: 2000 },
  });
const ask = (model: string): ChatRequest => ({ model, messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }] });
const SONNET = 'openrouter/anthropic/claude-sonnet-4.5';

afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe('OpenRouter provider', () => {
  it('lists prefixed models, sends the bare model with the key, counts cost from its prices', async () => {
    const { fetch, calls } = mockFetch([models(), completion()]);
    const openrouter = new OpenRouterAdapter({ key: async () => 'sk-or-1', fetch });
    const router = new ModelRouter({ rules: [{ match: 'openrouter/', provider: 'openrouter' }] }).register(openrouter);
    await router.chat(ask(SONNET));

    expect(calls.map((c) => c.url)).toEqual([
      'https://openrouter.ai/api/v1/models',
      'https://openrouter.ai/api/v1/chat/completions',
    ]);
    expect(calls[1]?.init?.headers?.authorization).toBe('Bearer sk-or-1');
    expect(callBody(calls[1]!)['model']).toBe('anthropic/claude-sonnet-4.5');
    expect(router.costs[0]?.costUsd).toBeCloseTo((1000 * 3 + 2000 * 15) / 1_000_000);
    expect((await openrouter.listModels()).map((m) => m.id)).toEqual([SONNET, 'openrouter/openrouter/auto']);
    expect(openrouter.price('openrouter/openrouter/auto')).toBeUndefined(); // a dynamic price is not guessed
    expect(JSON.stringify(openrouter)).not.toContain('sk-or-1');
  });

  it('asks for usage in streams and counts it', async () => {
    const { fetch, calls } = mockFetch([
      models(),
      sseResponse([
        `data: ${JSON.stringify({ id: 's', model: 'x', choices: [{ delta: { content: 'hi' }, finish_reason: 'stop' }] })}`,
        `data: ${JSON.stringify({ id: 's', model: 'x', choices: [], usage: { prompt_tokens: 10, completion_tokens: 20 } })}`,
        'data: [DONE]',
      ]),
    ]);
    const events: StreamEvent[] = [];
    for await (const e of new OpenRouterAdapter({ key: async () => 'sk-or-1', fetch }).chatStream(ask(SONNET))) {
      events.push(e);
    }
    expect(callBody(calls[1]!)['stream_options']).toEqual({ include_usage: true });
    expect(events.at(-1)).toMatchObject({ type: 'done', response: { usage: { inputTokens: 10, outputTokens: 20 } } });
  });

  it('without a key: a clear error and no request leaves', async () => {
    const { fetch, calls } = mockFetch([]);
    const openrouter = new OpenRouterAdapter({ key: async () => undefined, fetch });
    await expect(openrouter.chat(ask('openrouter/x'))).rejects.toMatchObject({
      code: 'auth',
      message: expect.stringContaining('uas auth login openrouter'),
    });
    expect(calls).toHaveLength(0);
  });

  it('factory: off by default; when on, the shell key wins over the keychain key', async () => {
    expect(buildProviderRouter(UasConfigSchema.parse({})).providerIds).not.toContain('openrouter');
    const seen: string[] = [];
    vi.stubGlobal('fetch', async (url: string, init?: { headers?: Record<string, string> }) => {
      seen.push(`${url} ${init?.headers?.authorization ?? ''}`);
      return url.endsWith('/v1/models') ? models() : completion();
    });
    const store = new MemoryTokenStore();
    await store.set('openrouter', { accessToken: 'sk-or-keychain' });
    const config = UasConfigSchema.parse({ providers: { openrouter: { enabled: true } } });

    await buildProviderRouter(config, undefined, { tokenStore: store }).chat(ask(SONNET));
    vi.stubEnv('OPENROUTER_API_KEY', 'sk-or-shell');
    await buildProviderRouter(config, undefined, { tokenStore: store }).chat(ask(SONNET));
    expect(seen.filter((s) => s.includes('/chat/completions'))).toEqual([
      'https://openrouter.ai/api/v1/chat/completions Bearer sk-or-keychain',
      'https://openrouter.ai/api/v1/chat/completions Bearer sk-or-shell',
    ]);
  });

  it('checks a pasted key against /v1/key (the model list is public)', async () => {
    const { fetch, calls } = mockFetch([jsonResponse({ data: {} })]);
    expect(await checkKey('openrouter', 'sk-or-1', 'https://openrouter.ai/api', fetch)).toEqual({ works: true });
    expect(calls[0]?.url).toBe('https://openrouter.ai/api/v1/key');
    expect(calls[0]?.init?.headers?.authorization).toBe('Bearer sk-or-1');
  });
});
```

- [ ] **Step 2: Run the test to see it fail**

Run: `npx vitest run tests/unit/provider-openrouter.test.ts`
Expected: FAIL with "Failed to load url ../../src/intelligence/providers/openrouter.js".

- [ ] **Step 3: Optional price on adapters, used by the router**

In `src/intelligence/providers/interface.ts`, in `ProviderAdapter`, add after `billing`:

```ts
  /** Price per 1M tokens for a model, when the provider publishes it (OpenRouter). Config `prices` win. */
  price?(model: UasId): { readonly inputPerMTokens: number; readonly outputPerMTokens: number } | undefined;
```

In `src/intelligence/providers/router.ts`, in `recordCost`, replace the `const price = ...` line with:

```ts
    const price = adapter.billing === 'flat' ? undefined : (this.prices.get(model) ?? adapter.price?.(model)); // plans: quota, not money
```

(`model` here is the request's model, e.g. `openrouter/anthropic/claude-sonnet-4.5`; `OpenRouterAdapter.price` strips the prefix.)

- [ ] **Step 4: Stream usage in the OpenAI adapter**

In `src/intelligence/providers/openai.ts`:

Add to `OpenAIOptions`:

```ts
  /** Ask for token usage in streams (`stream_options.include_usage`) so cost counting works. */
  streamUsage?: boolean;
```

In `OpenAIStreamChunk`, make `choices` optional and add `usage`:

```ts
interface OpenAIStreamChunk {
  id: string;
  model: string;
  choices?: Array<{
    delta: {
      role?: string;
      content?: string;
      tool_calls?: Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>;
    };
    finish_reason: string | null;
  }>;
  usage?: { prompt_tokens?: number; completion_tokens?: number } | null;
}
```

In the class, add the field `private readonly streamUsage: boolean;` next to `timeoutMs`, and in the constructor add:

```ts
    this.streamUsage = options.streamUsage ?? false;
```

In `chatStream`, replace:

```ts
      const choice = chunk.choices[0];
      if (!choice) continue;
```

with:

```ts
      if (chunk.usage) {
        usage.inputTokens = chunk.usage.prompt_tokens ?? 0;
        usage.outputTokens = chunk.usage.completion_tokens ?? 0;
      }
      const choice = chunk.choices?.[0];
      if (!choice) continue;
```

(The `done` event is sent after the loop, so a usage chunk that comes last is still counted.)

In `buildBody`, after the `body` object is made (before the `max_tokens` line), add:

```ts
    if (stream && this.streamUsage) body.stream_options = { include_usage: true };
```

- [ ] **Step 5: Write the OpenRouter adapter**

Create `src/intelligence/providers/openrouter.ts`:

```ts
/**
 * UAS — OpenRouter provider (the `key-sign-in` way). OpenAI format at https://openrouter.ai/api.
 *
 * Models are named `openrouter/<model>`. The key is looked up when each call starts (shell/.env
 * first, then the keychain: spec D2). Prices come from OpenRouter's public model list, so cost
 * counting and spend limits work as for other keys.
 */
import { inspect } from 'node:util';
import type { AuthKind, ProviderAuth } from './auth.js';
import { detectProfile } from './capabilities.js';
import { defaultFetch, readJson, type FetchFn } from './http.js';
import type { ChatRequest, ChatResponse, ModelInfo, ProviderAdapter, ProviderError, StreamEvent, UasId } from './interface.js';
import { OpenAIAdapter } from './openai.js';
import { bareModel, withPrefix } from './prefix.js';

export const OPENROUTER_URL = 'https://openrouter.ai/api';
const NO_KEY = 'No OpenRouter key. Sign in (uas auth login openrouter) or set OPENROUTER_API_KEY.';

/** Bearer auth whose key is set before each call. Never serialized. */
class LoadedKeyAuth implements ProviderAuth {
  readonly kind: AuthKind = 'apiKey';
  key: string | undefined;

  headers(): Record<string, string> {
    if (this.key === undefined) throw new Error(NO_KEY);
    return { authorization: `Bearer ${this.key}` };
  }
  toJSON(): Record<string, string> {
    return { kind: this.kind, provider: 'openrouter' };
  }
  [inspect.custom](): string {
    return 'LoadedKeyAuth(openrouter)';
  }
}

interface Price {
  readonly inputPerMTokens: number;
  readonly outputPerMTokens: number;
}

interface OpenRouterModels {
  data?: Array<{
    id: string;
    name?: string;
    context_length?: number;
    pricing?: { prompt?: string; completion?: string };
  }>;
}

export interface OpenRouterOptions {
  /** The key, looked up when a call starts. */
  readonly key: () => Promise<string | undefined>;
  readonly baseUrl?: string;
  readonly fetch?: FetchFn;
}

export class OpenRouterAdapter implements ProviderAdapter {
  readonly id = 'openrouter';
  readonly name = 'OpenRouter';
  private readonly auth = new LoadedKeyAuth();
  private readonly key: () => Promise<string | undefined>;
  private readonly inner: OpenAIAdapter;
  private readonly baseUrl: string;
  private readonly fetch: FetchFn;
  private models: readonly ModelInfo[] = [];
  private readonly prices = new Map<UasId, Price>();
  private loaded: Promise<void> | undefined;

  constructor(options: OpenRouterOptions) {
    this.key = options.key;
    this.baseUrl = (options.baseUrl ?? OPENROUTER_URL).replace(/\/+$/, '');
    this.fetch = options.fetch ?? defaultFetch;
    this.inner = new OpenAIAdapter({ auth: this.auth, baseUrl: this.baseUrl, fetch: this.fetch, streamUsage: true });
  }

  /** The model list is public and carries the prices. */
  async listModels(): Promise<readonly ModelInfo[]> {
    await this.loadModels();
    return withPrefix(this.id, this.models);
  }

  /** Price per million tokens, once the model list is loaded. */
  price(model: UasId): Price | undefined {
    return this.prices.get(bareModel(this.id, model));
  }

  async chat(request: ChatRequest): Promise<ChatResponse> {
    await this.before();
    return this.inner.chat({ ...request, model: bareModel(this.id, request.model) });
  }

  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    await this.before();
    yield* this.inner.chatStream({ ...request, model: bareModel(this.id, request.model) });
  }

  private async before(): Promise<void> {
    this.auth.key = await this.key();
    if (this.auth.key === undefined) throw { code: 'auth', message: NO_KEY, retryable: false } satisfies ProviderError;
    await this.loadModels(); // prices for cost counting
  }

  private loadModels(): Promise<void> {
    return (this.loaded ??= (async () => {
      const res = await this.fetch(`${this.baseUrl}/v1/models`, { signal: AbortSignal.timeout(10_000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const data = await readJson<OpenRouterModels>(res);
      this.models = (data.data ?? []).map((m) => ({
        id: m.id,
        name: m.name ?? m.id,
        capabilities: detectProfile(this.id, m.id).capabilities,
        ...(m.context_length !== undefined ? { maxContextTokens: m.context_length } : {}),
      }));
      for (const m of data.data ?? []) {
        const input = Number(m.pricing?.prompt);
        const output = Number(m.pricing?.completion);
        // A negative price means "decided per request" (openrouter/auto): not guessed.
        if (input >= 0 && output >= 0) this.prices.set(m.id, { inputPerMTokens: input * 1e6, outputPerMTokens: output * 1e6 });
      }
    })().catch(() => {
      this.loaded = undefined; // offline: try again on the next call
    }));
  }
}
```

- [ ] **Step 6: Key name, endpoint, and factory wiring**

In `src/runtime/provider-switches.ts`, add to `KEY_ENV`:

```ts
  openrouter: 'OPENROUTER_API_KEY',
```

In `src/runtime/factory.ts`:

Add the import:

```ts
import { OPENROUTER_URL, OpenRouterAdapter } from '../intelligence/providers/openrouter.js';
```

Add `openrouter: OPENROUTER_URL,` to `DEFAULT_ENDPOINTS`, and change `BUILTIN_PROVIDERS` to:

```ts
const BUILTIN_PROVIDERS: ReadonlySet<string> = new Set(['anthropic', 'openai', 'ollama', 'gemini', 'openrouter']);
```

In `buildProviderRouter`, replace the `prefixed` line from Task 3 with:

```ts
  const openrouterOn = on('openrouter');
  const openrouterUrl = providerEndpoint(config, 'openrouter') ?? OPENROUTER_URL;
  // `<id>/<model>` goes to that provider (only the ones that are on).
  const prefixed = [...plans.map((p) => p.adapter.id), ...(openrouterOn ? ['openrouter'] : [])];
```

In `allowedEndpoints`, add after the Gemini line:

```ts
        ...(openrouterOn ? [openrouterUrl] : []),
```

After the plan registration loop (where `tokenStore` exists), add:

```ts
  // OpenRouter: the key is looked up on each call (shell/.env first, then the keychain).
  if (openrouterOn) {
    router.register(
      new OpenRouterAdapter({
        key: async () =>
          providerKey(config, 'openrouter') ??
          (await tokenStore.get('openrouter').catch(() => undefined))?.accessToken,
        baseUrl: openrouterUrl,
        fetch,
      })
    );
  }
```

- [ ] **Step 7: Check an OpenRouter key against `/v1/key`**

In `src/runtime/provider-settings.ts`, in `modelListRequest`, add before the last `return`:

```ts
  if (id === 'openrouter') {
    // The model list is public, so ask about the key itself.
    return { url: `${apiRoot(baseUrl)}/v1/key`, headers: new ApiKeyAuth(key).headers() };
  }
```

(The dashboard "Set key" route finds the URL with `providerEndpoint`, which now knows `openrouter` from `DEFAULT_ENDPOINTS`.)

- [ ] **Step 8: Run the tests**

Run: `npx vitest run tests/unit/provider-openrouter.test.ts tests/unit/provider-openai.test.ts tests/unit/provider-router.test.ts tests/unit/provider-custom.test.ts tests/unit/provider-settings.test.ts tests/integration/provider-switches.test.ts`
Expected: PASS (all).

- [ ] **Step 9: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 10: Commit**

```bash
git add src/intelligence/providers/openrouter.ts src/intelligence/providers/interface.ts src/intelligence/providers/router.ts src/intelligence/providers/openai.ts src/runtime/provider-switches.ts src/runtime/factory.ts src/runtime/provider-settings.ts tests/unit/provider-openrouter.test.ts
git commit -m "feat(providers): OpenRouter provider with keychain or env key and counted cost"
```

---

### Task 5: OpenRouter sign-in (key exchange), `--save-to`, sign-out notes

**Files:**
- Modify: `src/intelligence/providers/subscription.ts` (`SignInMethod`, `SubscriptionAdapter`, `disabledReason`, `signInKeyExchange`, `signIn`, OpenRouter entry)
- Modify: `src/control/cli/index.ts` (`CliContext.openUrl`)
- Modify: `src/control/cli/commands/auth.ts` (`--save-to`, key save, logout notes)
- Modify: `src/interop/api/subscriptions.ts` (sign-out `note`)
- Modify: `src/runtime/provider-settings.ts` (key grants are not plan rows)
- Test: `tests/unit/provider-openrouter-signin.test.ts` (new)

**Interfaces:**
- Consumes: `waitForRedirect(oauth, undefined, deps, pageUrl)` (Task 1); `KEY_ENV.openrouter` (Task 4).
- Produces: `SignInMethod` gains `'key-exchange'`; `SubscriptionAdapter.grant?: 'plan' | 'key'` and `signOutNote?: string`; `signInKeyExchange(oauth, deps): Promise<TokenSet>` (returns `{ accessToken: key }`); `SubscriptionStatus.note?: string`; `CliContext.openUrl?: (url: string) => void | Promise<void>`.

- [ ] **Step 1: Write the failing test**

Create `tests/unit/provider-openrouter-signin.test.ts`:

```ts
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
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
        page = await comeBack(url);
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
});
```

- [ ] **Step 2: Run the test to see it fail**

Run: `npx vitest run tests/unit/provider-openrouter-signin.test.ts`
Expected: FAIL. `OPENROUTER` is undefined (no built-in entry), and `openUrl` is not a `CliContext` field.

- [ ] **Step 3: Key-exchange method and the OpenRouter entry**

In `src/intelligence/providers/subscription.ts`:

Change `SignInMethod`:

```ts
export type SignInMethod = 'device-code' | 'oauth-pkce' | 'key-exchange';
```

In `SubscriptionAdapter`, add after `oauth?`:

```ts
  /** What sign-in gives: `plan` tokens (flat cost, default) or an API `key` (metered, spec D4). */
  readonly grant?: 'plan' | 'key';
  /** Shown after sign-out (e.g. where to cancel a key the provider keeps). */
  readonly signOutNote?: string;
```

Add this entry at the end of `BUILTIN_SUBSCRIPTIONS`:

```ts
  {
    id: 'openrouter',
    name: 'OpenRouter',
    method: 'key-exchange',
    grant: 'key',
    terms: 'allowed',
    termsNote: 'OpenRouter lets any app get an API key by sign-in. Use is billed to your OpenRouter credits.',
    signOutNote: 'The key still works at OpenRouter. To cancel it, go to https://openrouter.ai/keys',
    oauth: {
      clientId: 'uas', // not sent: OpenRouter needs no app registration
      authorizeUrl: 'https://openrouter.ai/auth',
      tokenUrl: 'https://openrouter.ai/api/v1/auth/keys',
      callbackHost: 'localhost', // OpenRouter allows any localhost port; the server listens on 127.0.0.1
      extraParams: { key_label: 'UAS' },
    },
  },
```

In `disabledReason`, replace the `oauth-pkce` check with:

```ts
  if (adapter.method !== 'device-code' && adapter.oauth.authorizeUrl === undefined) {
    return 'disabled: needs "authorizeUrl"';
  }
```

Add after `signInPkce`:

```ts
/**
 * Key exchange (OpenRouter): the browser sign-in gives a code, the code gives an API key.
 * No `state`: OpenRouter's docs do not show it, and PKCE already binds the code to this sign-in.
 */
export async function signInKeyExchange(oauth: OAuthClient, deps: SignInDeps = {}): Promise<TokenSet> {
  const fetch = deps.fetch ?? defaultFetch;
  const authorizeUrl = oauth.authorizeUrl;
  if (authorizeUrl === undefined) throw new Error('key-exchange sign-in needs "authorizeUrl"');
  const verifier = base64url(randomBytes(32));
  const challenge = base64url(createHash('sha256').update(verifier).digest());
  const { query } = await waitForRedirect(oauth, undefined, deps, (redirectUri) => {
    const url = new URL(authorizeUrl);
    const params = { callback_url: redirectUri, code_challenge: challenge, code_challenge_method: 'S256', ...oauth.extraParams };
    for (const [name, value] of Object.entries(params)) url.searchParams.set(name, value);
    return url.toString();
  });
  const res = await fetch(oauth.tokenUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'application/json' },
    body: JSON.stringify({ code: query.get('code'), code_verifier: verifier, code_challenge_method: 'S256' }),
    ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as { key?: unknown; error?: { message?: unknown } };
  if (!res.ok || typeof body.key !== 'string') {
    const why = typeof body.error?.message === 'string' ? body.error.message : 'no key in the answer';
    throw new OAuthError(`HTTP ${res.status}`, why);
  }
  return { accessToken: body.key };
}
```

In `signIn`, add after the `device-code` line:

```ts
  if (adapter.method === 'key-exchange') return signInKeyExchange(oauth, deps);
```

- [ ] **Step 4: Key grants are not plans in the provider rows**

In `src/runtime/provider-settings.ts`, at the top of the `for (const { adapter } of subscriptionPlans(config))` loop body, add:

```ts
    if (adapter.grant === 'key') continue; // a key from sign-in: shown on its provider's key row
```

- [ ] **Step 5: CLI test seam for the browser**

In `src/control/cli/index.ts`, add to `CliContext` after `tokenStore`:

```ts
  /** Opens a sign-in page. Defaults to the system browser. */
  readonly openUrl?: (url: string) => void | Promise<void>;
```

- [ ] **Step 6: `uas auth` — `--save-to`, key save, sign-out notes**

Replace `src/control/cli/commands/auth.ts` with:

```ts
/**
 * UAS — `uas auth` command (IN-015): sign in to LLM subscription plans and key-sign-in providers.
 *
 *   uas auth list                                   plans, and why a plan is disabled
 *   uas auth login <id> [--save-to keychain|env]    official sign-in (device code, browser + PKCE, key exchange)
 *   uas auth logout <id>                            revoke at the provider and delete the token (one command)
 *
 * Tokens go to the OS keychain; a key from sign-in may go to ~/.uas/.env instead. Never printed.
 */
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { subscriptionPlans } from '../../../runtime/factory.js';
import { keyEnvName, providerKey } from '../../../runtime/provider-switches.js';
import { loadedFromEnvFile, parseEnvFile, writeEnvValue } from '../../../infrastructure/config/env-file.js';
import { disabledReason, revokeTokens, signIn } from '../../../intelligence/providers/subscription.js';
import { defaultFetch } from '../../../intelligence/providers/http.js';
import { KeychainTokenStore, type TokenStore } from '../../../security/token-store.js';
import { flagString, type Command, type ParsedArgs, type CliContext } from '../index.js';

const USAGE = 'uas auth <list | login <id> [--save-to keychain|env] | logout <id>>';

/** Best effort: open the sign-in page in the default browser (no shell). */
function openBrowser(url: string): void {
  const [cmd, args] =
    process.platform === 'darwin'
      ? ['open', [url]]
      : process.platform === 'win32'
        ? ['rundll32', ['url.dll,FileProtocolHandler', url]]
        : ['xdg-open', [url]];
  spawn(cmd as string, args as string[], { stdio: 'ignore', detached: true })
    .on('error', () => undefined)
    .unref();
}

/** Spec D2: a key from sign-in goes to the keychain (default) or ~/.uas/.env, never both. */
async function saveSignInKey(
  ctx: CliContext,
  id: string,
  key: string,
  saveTo: string,
  store: TokenStore
): Promise<void> {
  const envPath = join(ctx.globalDir ?? join(homedir(), '.uas'), '.env');
  const name = keyEnvName(ctx.config, id) ?? `UAS_${id.toUpperCase()}_API_KEY`;
  const fromShell = process.env[name] !== undefined && !loadedFromEnvFile.has(name);
  if (saveTo === 'env') {
    writeEnvValue(envPath, name, key);
    await store.delete(id);
    ctx.out(`Signed in. The key is in ${envPath} as ${name}.`);
  } else {
    await store.set(id, { accessToken: key });
    if (existsSync(envPath) && parseEnvFile(readFileSync(envPath, 'utf8')).has(name)) {
      writeEnvValue(envPath, name, undefined);
      ctx.out(`Removed the old ${name} from ${envPath}.`);
    }
    ctx.out('Signed in. The key is in the OS keychain.');
  }
  if (fromShell) ctx.out(`Note: ${name} is set in your shell, and UAS uses that key first.`);
}

export const authCommand: Command = {
  name: 'auth',
  description: 'sign in to LLM plans and key-sign-in providers (OAuth)',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', id] = args.positionals;
    const plans = subscriptionPlans(ctx.config);
    const store = ctx.tokenStore ?? new KeychainTokenStore();

    if (action === 'list') {
      for (const { adapter } of plans) {
        const reason = disabledReason(adapter);
        const signedIn = reason === undefined && (await store.get(adapter.id).catch(() => undefined)) !== undefined;
        ctx.out(`${adapter.id.padEnd(12)} ${adapter.name}: ${reason ?? (signedIn ? 'signed in' : 'not signed in')}`);
      }
      return 0;
    }

    const plan = plans.find((p) => p.adapter.id === id);
    if (id === undefined || plan === undefined || (action !== 'login' && action !== 'logout')) {
      ctx.err(id !== undefined && plan === undefined ? `Unknown plan "${id}". See: uas auth list` : USAGE);
      return 2;
    }
    const { adapter } = plan;
    try {
      if (action === 'login') {
        const saveTo = flagString(args, 'save-to') ?? 'keychain';
        if (saveTo !== 'keychain' && !(saveTo === 'env' && adapter.grant === 'key')) {
          ctx.err(
            adapter.grant === 'key'
              ? '--save-to must be "keychain" or "env"'
              : `${adapter.name} keeps its sign-in in the OS keychain only`
          );
          return 2;
        }
        const tokens = await signIn(adapter, {
          store,
          showCode: ({ userCode, verificationUri, verificationUriComplete }) =>
            ctx.out(`Open ${verificationUriComplete ?? verificationUri} and enter the code: ${userCode}`),
          openUrl: async (url) => {
            ctx.out(`Sign in in your browser. If it does not open, go to:\n  ${url}`);
            await (ctx.openUrl ?? openBrowser)(url);
          },
        });
        if (adapter.grant === 'key') {
          await saveSignInKey(ctx, adapter.id, tokens.accessToken, saveTo, store);
          return 0;
        }
        await store.set(adapter.id, tokens);
        ctx.out(`Signed in to ${adapter.name}. The token is in the OS keychain.`);
        return 0;
      }
      const tokens = await store.get(adapter.id);
      if (tokens !== undefined) {
        await revokeTokens(adapter.oauth, tokens, defaultFetch).catch((err: unknown) =>
          ctx.err(`Could not revoke at the provider (${err instanceof Error ? err.message : String(err)}).`)
        );
      }
      await store.delete(adapter.id);
      ctx.out(`Signed out of ${adapter.name}. The sign-in is removed from this machine.`);
      if (adapter.grant === 'key' && providerKey(ctx.config, adapter.id) !== undefined) {
        ctx.out(
          `${keyEnvName(ctx.config, adapter.id) ?? 'The key'} is still set (shell or ~/.uas/.env). UAS uses it until you remove it.`
        );
      }
      if (adapter.signOutNote !== undefined) ctx.out(adapter.signOutNote);
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    }
  },
};
```

- [ ] **Step 7: Sign-out note from the dashboard sessions**

In `src/interop/api/subscriptions.ts`, add to `SubscriptionStatus`:

```ts
  /** After sign-out: what the user may still need to do (e.g. cancel a key at the provider). */
  readonly note?: string;
```

In `logout`, replace `this.statuses.set(id, { state: 'signed-out' });` (inside the `try`) with:

```ts
      this.statuses.set(id, {
        state: 'signed-out',
        ...(adapter?.signOutNote !== undefined ? { note: adapter.signOutNote } : {}),
      });
```

- [ ] **Step 8: Run the tests**

Run: `npx vitest run tests/unit/provider-openrouter-signin.test.ts tests/unit/subscription-signin.test.ts tests/unit/provider-subscription.test.ts tests/unit/subscription-sessions.test.ts tests/unit/provider-settings.test.ts`
Expected: PASS (all).

- [ ] **Step 9: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 10: Commit**

```bash
git add src/intelligence/providers/subscription.ts src/control/cli/index.ts src/control/cli/commands/auth.ts src/interop/api/subscriptions.ts src/runtime/provider-settings.ts tests/unit/provider-openrouter-signin.test.ts
git commit -m "feat(auth): OpenRouter key sign-in with --save-to keychain|env and sign-out notes"
```

---

### Task 6: Provider rows grouped by company (Rule 1), CLI list

**Files:**
- Modify: `src/runtime/provider-settings.ts` (`Credential`, `Way`, `ProviderRow`, `NAMES`, `keyRow`, `providerRows`)
- Modify: `src/control/cli/commands/provider.ts` (grouped output)
- Modify: `tests/unit/provider-settings.test.ts`, `tests/integration/control/provider-cli.test.ts`

**Interfaces:**
- Consumes: `KEY_ENV.openrouter` (Task 4); `adapter.grant` (Task 5).
- Produces: `ProviderRow.group: string` (`anthropic | openai | google | github | openrouter | ollama | custom`), `ProviderRow.way: Way` (`'key' | 'plan' | 'key-sign-in' | 'local' | 'custom'`), `Credential` gains `'keychain'`. Rows come sorted by group in that order.

- [ ] **Step 1: Write the failing tests**

In `tests/unit/provider-settings.test.ts`, replace the first test (`'lists every provider and plan off with locked-plan notes'`) with these two:

```ts
  it('groups every way by company, all off, with locked-plan notes', async () => {
    const rows = await providerRows(cfg({}), { env: {} });
    expect(rows.map((row) => [row.group, row.id, row.way])).toEqual([
      ['anthropic', 'anthropic', 'key'],
      ['anthropic', 'claude', 'plan'],
      ['openai', 'openai', 'key'],
      ['openai', 'chatgpt', 'plan'],
      ['google', 'gemini', 'key'],
      ['google', 'gemini-plan', 'plan'],
      ['github', 'copilot', 'plan'],
      ['openrouter', 'openrouter', 'key-sign-in'],
      ['ollama', 'ollama', 'local'],
    ]);
    expect(rows.every((row) => !row.enabled)).toBe(true);
    expect(rows.find((row) => row.id === 'claude')).toMatchObject({ kind: 'plan', locked: true });
    expect(rows.find((row) => row.id === 'claude')?.note).toContain("Anthropic's terms do not allow");
    expect(rows.find((row) => row.id === 'chatgpt')).toMatchObject({ locked: false });
    expect(rows.find((row) => row.id === 'ollama')).toMatchObject({ kind: 'local', credential: 'not-needed' });
  });

  it('OpenRouter: a key from sign-in shows as keychain; with no key the note names both ways', async () => {
    const on = cfg({ providers: { openrouter: { enabled: true } } });
    const none = (await providerRows(on, { env: {} })).find((row) => row.id === 'openrouter');
    expect(none).toMatchObject({ credential: 'none', keyEnv: 'OPENROUTER_API_KEY' });
    expect(none?.note).toContain('uas auth login openrouter');

    const keychain = (await providerRows(on, { env: {}, signedIn: async (id) => id === 'openrouter' })).find(
      (row) => row.id === 'openrouter'
    );
    expect(keychain).toMatchObject({ credential: 'keychain' });
    expect(keychain?.note).toBeUndefined();

    const shell = await providerRows(on, { env: { OPENROUTER_API_KEY: 'sk-or-shell' }, signedIn: async () => true });
    expect(shell.find((row) => row.id === 'openrouter')).toMatchObject({ credential: 'shell' });
    expect(JSON.stringify(shell)).not.toContain('sk-or-shell');
  });
```

In `tests/integration/control/provider-cli.test.ts`, after `expect(out.join('\n')).toContain('ollama');` add:

```ts
    expect(out).toContain('openrouter:');
    expect(out.some((line) => /^\s+ollama\s+off\s+local\s/.test(line))).toBe(true);
```

- [ ] **Step 2: Run the tests to see them fail**

Run: `npx vitest run tests/unit/provider-settings.test.ts tests/integration/control/provider-cli.test.ts`
Expected: FAIL (`group` and `way` are undefined; there is no `openrouter` row; there is no `openrouter:` line).

- [ ] **Step 3: Rows with `group` and `way`**

In `src/runtime/provider-settings.ts`, replace the block from `export type Credential` through the end of `providerRows` with:

```ts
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
```

(This block already has the `if (adapter.grant === 'key') continue;` line from Task 5. Keep one copy only. `Array.prototype.sort` is stable, so rows keep their order inside a group: key before plan.)

- [ ] **Step 4: Grouped `uas provider list`**

In `src/control/cli/commands/provider.ts`, replace the `if (action === 'list') { ... }` block with:

```ts
    if (action === 'list') {
      let group = '';
      for (const row of rows) {
        if (row.group !== group) {
          group = row.group;
          ctx.out(`${group}:`);
        }
        const state = row.enabled ? 'on' : 'off';
        ctx.out(`  ${row.id.padEnd(14)} ${state.padEnd(4)} ${row.way.padEnd(12)} ${row.note ?? row.credential}`);
      }
      return 0;
    }
```

- [ ] **Step 5: Run the tests**

Run: `npx vitest run tests/unit/provider-settings.test.ts tests/integration/control/provider-cli.test.ts tests/integration/provider-settings-api.test.ts`
Expected: PASS (all). `provider-settings-api.test.ts` uses `toMatchObject`, so the new fields need no change there.

- [ ] **Step 6: Typecheck**

Run: `npm run typecheck`
Expected: no errors.

- [ ] **Step 7: Commit**

```bash
git add src/runtime/provider-settings.ts src/control/cli/commands/provider.ts tests/unit/provider-settings.test.ts tests/integration/control/provider-cli.test.ts
git commit -m "feat(settings): group provider ways by company; keychain credential; OpenRouter row"
```

---

### Task 7: Dashboard — grouped Providers view, OpenRouter buttons, sign-out note

**Files:**
- Modify: `dashboard/src/api/types.ts` (`ProviderCredential`, `ProviderRow`, `SubscriptionStatus`)
- Modify: `dashboard/src/views/ProvidersView.tsx`
- Modify: `dashboard/src/styles.css` (`.provider-group`)
- Modify: `dashboard/src/i18n/locales/*.json` (17 files: 2 keys each)
- Test: `dashboard/src/views/ProvidersView.test.tsx`

**Interfaces:**
- Consumes: rows with `group`, `way`, `credential: 'keychain'` (Task 6); `SubscriptionStatus.note` from `DELETE /api/v1/settings/providers/<id>/sign-in` (Task 5).
- Produces: i18n keys `providersView.credentialKeychain`, `providersView.groupCustom`.

- [ ] **Step 1: Write the failing tests**

In `dashboard/src/views/ProvidersView.test.tsx`:

Change the import from `@testing-library/react` to:

```ts
import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
```

Add `group` and `way` to the 3 rows in `BASE`:
- ollama row: `group: 'ollama', way: 'local',`
- claude row: `group: 'anthropic', way: 'plan',`
- testplan row: `group: 'custom', way: 'plan',`

In `mockApi`, change the sign-in DELETE line to:

```ts
      if (url.endsWith('/sign-in') && method === 'DELETE') {
        return Response.json({ state: 'signed-out', note: 'To cancel it, go to https://openrouter.ai/keys' });
      }
```

Add these tests at the end of `describe('ProvidersView', ...)`:

```tsx
  const openrouter = (credential: 'none' | 'keychain'): SettingsInfo => ({
    ...BASE,
    providers: [
      BASE.providers[1]!, // Claude (anthropic)
      {
        id: 'openrouter',
        name: 'OpenRouter',
        group: 'openrouter',
        way: 'key-sign-in',
        kind: 'api',
        enabled: false,
        locked: false,
        credential,
        keyEnv: 'OPENROUTER_API_KEY',
      },
      BASE.providers[0]!, // Ollama
      BASE.providers[2]!, // Test plan (custom)
    ],
  });
  const row = (name: string): HTMLElement =>
    screen.getByText(name, { selector: 'b' }).closest('.provider-setting') as HTMLElement;

  it('groups rows by company; OpenRouter without a key offers both a key and sign-in', async () => {
    mockApi(openrouter('none'));
    render(<ProvidersView />);
    expect(await screen.findByRole('heading', { name: 'OpenRouter' })).toBeInTheDocument();
    expect(screen.getAllByRole('heading', { level: 3 }).map((h) => h.textContent)).toEqual([
      'Anthropic',
      'OpenRouter',
      'Ollama',
      'Custom endpoints',
    ]);
    expect(within(row('OpenRouter')).getByRole('button', { name: 'Set key' })).toBeInTheDocument();
    expect(within(row('OpenRouter')).getByRole('button', { name: 'Sign in' })).toBeInTheDocument();
  });

  it('OpenRouter with a key from sign-in: shows the keychain, signs out, shows where to cancel the key', async () => {
    mockApi(openrouter('keychain'));
    render(<ProvidersView />);
    expect(await screen.findByText('Key from sign-in (keychain)')).toBeInTheDocument();
    expect(within(row('OpenRouter')).queryByRole('button', { name: 'Set key' })).toBeNull();
    fireEvent.click(within(row('OpenRouter')).getByRole('button', { name: 'Sign out' }));
    expect(await screen.findByText(/openrouter\.ai\/keys/)).toBeInTheDocument();
  });
```

- [ ] **Step 2: Run the test to see it fail**

Run: `npm run dashboard:test -- src/views/ProvidersView.test.tsx`
Expected: FAIL (no headings; TypeScript says `group` and `way` are not in `ProviderRow`).

- [ ] **Step 3: Types**

In `dashboard/src/api/types.ts`, replace `ProviderCredential` and `ProviderRow`:

```ts
export type ProviderCredential = 'shell' | 'envFile' | 'keychain' | 'login' | 'none' | 'not-needed';
export interface ProviderRow {
  id: UasId;
  name: string;
  /** The company: rows come sorted by it. */
  group: string;
  way: 'key' | 'plan' | 'key-sign-in' | 'local' | 'custom';
  kind: 'api' | 'local' | 'custom' | 'plan';
  enabled: boolean;
  locked: boolean;
  credential: ProviderCredential;
  keyEnv?: string;
  baseUrl?: string;
  note?: string;
}
```

In `SubscriptionStatus`, add `note?: string;` after `error?: string;`.

- [ ] **Step 4: i18n keys in all 17 languages**

Run from the repo root:

```bash
node --input-type=module <<'EOF'
import { readFileSync, writeFileSync } from 'node:fs';
const T = {
  en: ['Key from sign-in (keychain)', 'Custom endpoints'],
  es: ['Clave del inicio de sesión (llavero)', 'Endpoints personalizados'],
  fr: ['Clé de la connexion (trousseau)', 'Points de terminaison personnalisés'],
  de: ['Schlüssel aus der Anmeldung (Schlüsselbund)', 'Eigene Endpunkte'],
  it: ["Chiave dall'accesso (portachiavi)", 'Endpoint personalizzati'],
  pt: ['Chave do login (chaveiro)', 'Endpoints personalizados'],
  ru: ['Ключ из входа (связка ключей)', 'Свои конечные точки'],
  uk: ['Ключ із входу (звʼязка ключів)', 'Власні кінцеві точки'],
  pl: ['Klucz z logowania (pęk kluczy)', 'Własne punkty końcowe'],
  tr: ['Oturum açmadan gelen anahtar (anahtar zinciri)', 'Özel uç noktalar'],
  ar: ['مفتاح من تسجيل الدخول (سلسلة المفاتيح)', 'نقاط نهاية مخصصة'],
  hi: ['साइन-इन से मिली कुंजी (कीचेन)', 'कस्टम एंडपॉइंट'],
  ja: ['サインインで取得したキー（キーチェーン）', 'カスタムエンドポイント'],
  ko: ['로그인으로 받은 키(키체인)', '사용자 지정 엔드포인트'],
  'zh-CN': ['登录获得的密钥（钥匙串）', '自定义端点'],
  vi: ['Khóa từ đăng nhập (chuỗi khóa)', 'Điểm cuối tùy chỉnh'],
  id: ['Kunci dari masuk (gantungan kunci)', 'Endpoint kustom'],
};
for (const [locale, [keychain, custom]] of Object.entries(T)) {
  const path = `dashboard/src/i18n/locales/${locale}.json`;
  const next = {};
  for (const [k, v] of Object.entries(JSON.parse(readFileSync(path, 'utf8')))) {
    next[k] = v;
    if (k === 'providersView.credentialEnvFile') {
      next['providersView.credentialKeychain'] = keychain;
      next['providersView.groupCustom'] = custom;
    }
  }
  if (!('providersView.credentialKeychain' in next)) throw new Error(`${locale}: anchor key missing`);
  writeFileSync(path, JSON.stringify(next, null, 2) + '\n');
}
EOF
npx prettier --check dashboard/src/i18n/locales
```

Expected: `All matched files use Prettier code style!`. If prettier lists a file, run `npx prettier --write dashboard/src/i18n/locales`, then check that `git diff --stat dashboard/src/i18n/locales` shows 2 added lines per file.

- [ ] **Step 5: The view**

In `dashboard/src/views/ProvidersView.tsx`:

Change the first import to:

```ts
import { Fragment, useState } from 'react';
```

Replace `credential()` with:

```ts
function credential(row: ProviderRow, t: ReturnType<typeof useT>): string {
  if (row.credential === 'shell') return t('providersView.credentialShell');
  if (row.credential === 'envFile') return t('providersView.credentialEnvFile');
  if (row.credential === 'keychain') return t('providersView.credentialKeychain');
  if (row.credential === 'login') return t('providersView.signedIn');
  if (row.credential === 'not-needed') return t('providersView.noKeyNeeded');
  return t('providersView.noKey');
}

/** Company names are brands: the same in every language. */
const GROUP_NAMES: Readonly<Record<string, string>> = {
  anthropic: 'Anthropic',
  openai: 'OpenAI',
  google: 'Google',
  github: 'GitHub',
  openrouter: 'OpenRouter',
  ollama: 'Ollama',
};
```

In `signOut`, replace:

```ts
      await api.signOutPlan(row.id);
      setAuth((old) => ({ ...old, [row.id]: { state: 'signed-out' } }));
```

with:

```ts
      const next = await api.signOutPlan(row.id);
      setAuth((old) => ({ ...old, [row.id]: next }));
```

Replace the whole `info.providers.map((row) => { ... })` call with:

```tsx
          info.providers.map((row, i) => {
            const status = auth[row.id];
            const signsIn = (row.way === 'plan' || row.way === 'key-sign-in') && !row.locked;
            const newGroup = i === 0 || info.providers[i - 1]?.group !== row.group;
            return (
              <Fragment key={row.id}>
                {newGroup && (
                  <h3 className="provider-group">{GROUP_NAMES[row.group] ?? t('providersView.groupCustom')}</h3>
                )}
                <div className="provider-setting">
                  <div className="provider-setting-main">
                    <b>{row.name}</b>
                    <span className="dim small">{credential(row, t)}</span>
                    {row.note !== undefined && <span className="faint small">{row.note}</span>}
                  </div>
                  <div className="provider-actions">
                    {row.kind !== 'plan' && row.keyEnv !== undefined && row.credential !== 'keychain' && (
                      <>
                        <button
                          className="link-btn"
                          onClick={() => {
                            setKeyFor(keyFor === row.id ? '' : row.id);
                            setKeyResult('');
                          }}
                        >
                          {t('providersView.setKey')}
                        </button>
                        {(row.credential === 'shell' || row.credential === 'envFile') && (
                          <button
                            className="link-btn"
                            onClick={() => void api.deleteProviderKey(row.id).then(refresh)}
                          >
                            {t('providersView.removeKey')}
                          </button>
                        )}
                      </>
                    )}
                    {signsIn && row.credential === 'none' && (
                      <button
                        className="link-btn acc"
                        disabled={busy === row.id || status?.state === 'pending'}
                        onClick={() => void signIn(row)}
                      >
                        {status?.state === 'pending' ? t('providersView.pending') : t('providersView.signIn')}
                      </button>
                    )}
                    {(row.credential === 'login' || row.credential === 'keychain') && (
                      <button className="link-btn" disabled={busy === row.id} onClick={() => void signOut(row)}>
                        {t('providersView.signOut')}
                      </button>
                    )}
                    <button
                      className="row-btn"
                      role="switch"
                      aria-checked={row.enabled}
                      aria-label={`${row.enabled ? t('providersView.turnOff') : t('providersView.turnOn')} ${row.name}`}
                      disabled={busy === row.id || (row.kind === 'plan' && row.locked)}
                      onClick={() => void toggle(row)}
                    >
                      {row.enabled ? t('providersView.on') : t('providersView.off')}
                    </button>
                  </div>
                  {keyFor === row.id && (
                    <div className="provider-key-form">
                      <input
                        aria-label={t('providersView.keyFor', { name: row.name })}
                        type="password"
                        dir="ltr"
                        autoComplete="off"
                        value={key}
                        placeholder={row.keyEnv}
                        onChange={(e) => setKey(e.target.value)}
                      />
                      <button
                        className="btn"
                        disabled={key === '' || busy === row.id}
                        onClick={() => void saveKey(row)}
                      >
                        {t('providersView.saveKey')}
                      </button>
                    </div>
                  )}
                  {keyFor === row.id && keyResult !== '' && <p className="line small">{keyResult}</p>}
                  {status?.state === 'pending' && status.verificationUrl !== undefined && (
                    <p className="line small">
                      {status.userCode !== undefined && <strong className="mono">{status.userCode} · </strong>}
                      <a className="acc" href={status.verificationUrl} target="_blank" rel="noreferrer noopener">
                        {t('providersView.openSignIn')}
                      </a>
                    </p>
                  )}
                  {status?.state === 'signed-out' && status.note !== undefined && (
                    <p className="line small">{status.note}</p>
                  )}
                  {status?.state === 'error' && <p className="line error">{status.error}</p>}
                </div>
              </Fragment>
            );
          })
```

(Hiding "Set key" while a keychain key exists keeps one copy only: the user signs out first, spec D2.)

- [ ] **Step 6: Group header style**

In `dashboard/src/styles.css`, add directly above `.provider-setting {`:

```css
.provider-group {
  margin: 0;
  padding: 12px 12px 4px;
  font: 500 11px var(--font-ui);
  color: var(--dim);
  text-transform: uppercase;
  letter-spacing: 0.08em;
}
```

- [ ] **Step 7: Run the dashboard tests and build**

Run: `npm run dashboard:test && npm run dashboard:build`
Expected: all tests PASS (including the i18n and locale tests); the build succeeds.

- [ ] **Step 8: Commit**

```bash
git add dashboard/src/api/types.ts dashboard/src/views/ProvidersView.tsx dashboard/src/views/ProvidersView.test.tsx dashboard/src/styles.css dashboard/src/i18n/locales
git commit -m "feat(dashboard): providers grouped by company; OpenRouter key or sign-in; sign-out note"
```

---

### Task 8: User guide and the full gate

**Files:**
- Modify: `docs/guides/provider-sign-in.md` (replace)

- [ ] **Step 1: Replace the user guide**

Replace `docs/guides/provider-sign-in.md` with:

````markdown
# Provider sign-in

UAS uses official sign-in flows and the OS keychain. It never drives Claude Code or Codex, scrapes browser sessions, or reuses another app's tokens. A locked way cannot be turned on from the dashboard or config.

Every provider shows every way to add it. A way that is not allowed still shows, locked, with a note. Signing in never turns a provider on: turn it on after you sign in (`uas provider on <id>` or the switch in **Settings › Providers**).

## Ways to add a provider

| Way | What you do | Cost |
| --- | --- | --- |
| `key` | Paste an API key in **Settings › Providers** (saved in `~/.uas/.env`, mode 0600) or set it in your shell | Counted per token |
| `plan` | Sign in with a paid plan. Tokens go to the OS keychain | Your plan's limits |
| `key-sign-in` | Sign in. The provider gives UAS an API key | Counted per token |
| `local` | Nothing. Runs on this machine | Free |
| `custom` | Give a URL (OpenAI or Anthropic format) and a key | Counted per token |

## Current support

| Provider | Way | State |
| --- | --- | --- |
| Anthropic | `key` | Works |
| Anthropic | `plan` (Claude Pro/Max) | Locked: Anthropic's terms do not allow other apps. Use a key. |
| OpenAI | `key` | Works |
| OpenAI | `plan` (ChatGPT Plus/Pro, "Sign in with ChatGPT") | Works. See below. |
| Google | `key` (Gemini API) | Works |
| Google | `plan` (Gemini) | Locked: Google allows only approved coding-app partners. Use a key. |
| GitHub | `plan` (Copilot) | Locked: needs the official Copilot SDK. Planned. |
| OpenRouter | `key` and `key-sign-in` | Works. See below. |
| Ollama | `local` | Works |
| Any OpenAI- or Anthropic-format server | `custom` | Works |

Planned next: Hugging Face, GitHub Models, and key presets (xAI, Kimi, Mistral, DeepSeek, MiniMax, Z.ai, Qwen). After that: cloud sign-in (Azure OpenAI, Vertex AI, Bedrock).

## ChatGPT plan

1. Sign in: `uas auth login chatgpt`, or **Settings › Providers › ChatGPT plan › Sign in**. Your browser opens OpenAI's page.
2. Turn it on: `uas provider on chatgpt`.
3. Use a model name with the `chatgpt/` prefix, for example `uas run --model chatgpt/gpt-5.5 "explain this repo"`.

- Use counts against your ChatGPT plan, not money. When the plan limit is reached, UAS stops and links to <https://chatgpt.com/settings/usage>. It does not switch to another provider by itself.
- On the first sign-in, UAS registers itself with OpenAI. It keeps the app ID OpenAI gives it in the keychain (`chatgpt-client`) and uses it again next time.
- Sign out: `uas auth logout chatgpt`. UAS cancels the sign-in at OpenAI and deletes the tokens.
- If sign-in fails with `invalid_client`, OpenAI may want to approve UAS first ([request a client ID](https://developers.openai.com/siwc/request-client-id)). Please report it.

## OpenRouter

One provider, two ways:

- **Key:** paste it in **Settings › Providers › OpenRouter › Set key**, or set `OPENROUTER_API_KEY` in your shell.
- **Sign in:** `uas auth login openrouter`. OpenRouter makes a key named "UAS", and UAS saves it in the OS keychain. Add `--save-to env` to save it in `~/.uas/.env` instead.

UAS uses the shell or `.env` key first, then the keychain key. It keeps one copy only.

Turn it on with `uas provider on openrouter`. Model names start with `openrouter/`, for example `openrouter/anthropic/claude-sonnet-4.5`. UAS counts cost from OpenRouter's prices, so spending limits work.

Sign out with `uas auth logout openrouter`. This deletes the keychain copy. The key still works at OpenRouter until you cancel it at <https://openrouter.ai/keys>.

## Google: Gemini plan

Google allows plan sign-in only through approved coding-app partners ([details](https://aistudio.google.com/docs/google-ai-plan-in-other-apps)). UAS is not an approved partner. Do not reuse an Antigravity login or an unofficial proxy. Use a Gemini API key.

## GitHub: Copilot

Copilot sign-in needs a GitHub OAuth App and the official Copilot SDK ([setup](https://docs.github.com/en/copilot/how-tos/copilot-sdk/setup/github-oauth)). The SDK runs its own agent with its own tools, so UAS will decide how to use it in a later part. Do not reuse VS Code's OAuth identity or undocumented Copilot endpoints.
````

- [ ] **Step 2: Run the full gate**

Run each command and check that it passes:

```bash
npm run lint
npm run format:check
npm run typecheck
npx vitest run --testTimeout=30000
npm run dashboard:test
npm run dashboard:build
```

Expected: lint, format and typecheck show no errors; Vitest shows 0 failed; the dashboard tests pass; the build succeeds. If one test times out only under load, run that file alone to confirm it passes before you treat it as a real failure.

- [ ] **Step 3: Commit**

```bash
git add docs/guides/provider-sign-in.md
git commit -m "docs: provider sign-in guide for ChatGPT plan and OpenRouter"
```

- [ ] **Step 4: Manual check by the user (real accounts; cannot run in CI)**

Give the user these steps:

```bash
npm run build
uas auth login chatgpt
uas provider on chatgpt
uas run --model chatgpt/gpt-5.5 "Say hello in five words"
uas auth login openrouter
uas provider on openrouter
uas run --model openrouter/anthropic/claude-sonnet-4.5 "Say hello in five words"
uas provider list
```

What to look for:
- R1: ChatGPT sign-in finishes. If it fails with `invalid_client`, self-registration needs OpenAI's approval (spec R1).
- R2: a ChatGPT run that uses tools works. If OpenAI answers HTTP 400 about tools, change `body()` in `src/intelligence/providers/openai-responses.ts` to the namespace format that OpenAI names in the error (spec R2).
- R3: the OpenRouter browser page comes back to UAS. If the browser cannot reach `localhost`, the loopback server must also listen on `::1` (spec R3).

---

## Not in this plan

- Parts 2, 3 and 4 of the spec (Hugging Face, GitHub Models, key presets; cloud sign-in; Copilot).
- A spend cap on the OpenRouter key at sign-in (`limit`). Add when users ask.
- Checking the ChatGPT `id_token` signature. Add when UAS reads identity claims.
- Stream usage for the OpenAI `key` way (its streams still count 0 tokens). One line: `streamUsage: true` on the factory's `OpenAIAdapter` for OpenAI. Separate fix.
