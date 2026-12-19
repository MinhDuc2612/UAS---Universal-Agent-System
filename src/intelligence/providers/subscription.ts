/**
 * UAS — Universal LLM subscription sign-in (IN-015).
 *
 * Plugs into the IN-014 `ProviderAuth` seam with no core changes:
 *
 * - `SubscriptionAdapter`: one per plan/provider. Declares the official
 *   sign-in method (OAuth 2.0 authorization code + PKCE with a loopback
 *   redirect, RFC 7636/8252, or the device authorization grant, RFC 8628)
 *   and a **terms gate**: an adapter whose provider terms are not confirmed
 *   to allow third-party apps ships disabled and says why. No web-session
 *   scraping, no browser cookies.
 * - `SubscriptionAuth`: the `ProviderAuth` (kind `subscription`). Tokens come
 *   from the OS keychain (`TokenStore`), refresh before expiry, never appear in
 *   `JSON.stringify`/`inspect`, logs, traces or errors.
 * - `SubscriptionProvider`: wraps an OpenAI- or Anthropic-format adapter.
 *   Flat cost (`billing: 'flat'`: the router charges $0), usage counted
 *   against the plan's limits (`PlanQuota`). At the limit (or on HTTP 429)
 *   it fails fast with `rateLimit` and stops (D3); only a `fallback` list
 *   the user wrote in a route is tried.
 */
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { inspect } from 'node:util';
import type { AuthKind, ProviderAuth } from './auth.js';
import type { ChatRequest, ChatResponse, ModelInfo, ProviderAdapter, ProviderError, StreamEvent } from './interface.js';
import { defaultFetch, type FetchFn } from './http.js';
import { bareModel, withPrefix } from './prefix.js';
import type { TokenSet, TokenStore } from '../../security/token-store.js';

export type TermsStatus = 'allowed' | 'unconfirmed' | 'forbidden';
export type SignInMethod = 'device-code' | 'oauth-pkce' | 'key-exchange';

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

/** One plan/provider sign-in. Add a provider by adding one of these. */
export interface SubscriptionAdapter {
  readonly id: string;
  readonly name: string;
  readonly method: SignInMethod;
  /** Do the provider's terms allow a third-party app to use this sign-in? */
  readonly terms: TermsStatus;
  /** Why the terms gate is closed (shown to the user). */
  readonly termsNote: string;
  readonly oauth?: OAuthClient;
  /** What sign-in gives: `plan` tokens (flat cost, default) or an API `key` (metered, spec D4). */
  readonly grant?: 'plan' | 'key';
  /** Shown after sign-out (e.g. where to cancel a key the provider keeps). */
  readonly signOutNote?: string;
}

const GEMINI_NOTE =
  "Google allows Gemini Ultra sign-in only through approved coding-app partners. UAS is not an approved partner. Use a Gemini API key or apply to Google's pilot.";
const COPILOT_NOTE =
  'GitHub supports Copilot OAuth apps, but UAS has not registered an OAuth app or wired the Copilot SDK. Use another provider.';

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

/** Every plan is listed; a locked plan says why. There is no bypass. */
export const BUILTIN_SUBSCRIPTIONS: readonly SubscriptionAdapter[] = [
  {
    id: 'claude',
    name: 'Claude plan (Pro/Max)',
    method: 'oauth-pkce',
    terms: 'forbidden',
    termsNote:
      "Anthropic's terms do not allow other apps to use Claude plan sign-in. Use an Anthropic API key instead.",
  },
  {
    id: 'chatgpt',
    name: 'ChatGPT plan (Plus/Pro) · Codex',
    method: 'oauth-pkce',
    terms: 'allowed',
    termsNote: 'OpenAI allows open-source apps to use "Sign in with ChatGPT". Use counts against your ChatGPT plan.',
    oauth: CHATGPT_OAUTH,
  },
  {
    id: 'gemini-plan',
    name: 'Gemini plan (Google AI)',
    method: 'oauth-pkce',
    terms: 'unconfirmed',
    termsNote: GEMINI_NOTE,
  },
  {
    id: 'copilot',
    name: 'GitHub Copilot',
    method: 'device-code',
    terms: 'allowed',
    termsNote: COPILOT_NOTE,
  },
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
];

/** Why the adapter cannot be used, or undefined when it can. */
export function disabledReason(adapter: SubscriptionAdapter): string | undefined {
  if (adapter.terms !== 'allowed') return `disabled (terms ${adapter.terms}): ${adapter.termsNote}`;
  if (adapter.oauth === undefined) return 'disabled: no OAuth client is set up';
  if (adapter.method === 'device-code' && adapter.oauth.deviceUrl === undefined) return 'disabled: needs "deviceUrl"';
  if (adapter.method !== 'device-code' && adapter.oauth.authorizeUrl === undefined) {
    return 'disabled: needs "authorizeUrl"';
  }
  return undefined;
}

// ── OAuth endpoints ──────────────────────────────────────────────────────

/** An OAuth error response (`error`, `error_description`). Never carries a token. */
export class OAuthError extends Error {
  constructor(
    readonly code: string,
    description?: string
  ) {
    super(description !== undefined ? `${code}: ${description}` : code);
    this.name = 'OAuthError';
  }
}

async function postForm(
  fetch: FetchFn,
  url: string,
  form: Record<string, string>,
  signal?: AbortSignal
): Promise<Record<string, unknown>> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' },
    body: new URLSearchParams(form).toString(),
    ...(signal !== undefined ? { signal } : {}),
  });
  const body = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok || typeof body['error'] === 'string') {
    const description = body['error_description'];
    throw new OAuthError(
      typeof body['error'] === 'string' ? body['error'] : `HTTP ${res.status}`,
      typeof description === 'string' ? description : undefined
    );
  }
  return body;
}

async function tokenRequest(
  fetch: FetchFn,
  url: string,
  form: Record<string, string>,
  now: number,
  previous?: TokenSet,
  signal?: AbortSignal
): Promise<TokenSet> {
  const body = await postForm(fetch, url, form, signal);
  const access = body['access_token'];
  if (typeof access !== 'string') throw new OAuthError('invalid_response', 'no access_token');
  const refresh = typeof body['refresh_token'] === 'string' ? body['refresh_token'] : previous?.refreshToken;
  const expiresIn = typeof body['expires_in'] === 'number' ? body['expires_in'] : undefined;
  return {
    accessToken: access,
    ...(refresh !== undefined ? { refreshToken: refresh } : {}),
    ...(expiresIn !== undefined ? { expiresAt: now + expiresIn * 1000 } : {}),
    ...(previous?.clientId !== undefined ? { clientId: previous.clientId } : {}),
  };
}

export interface SignInDeps {
  readonly fetch?: FetchFn;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  /** Device code: show the code and where to enter it. */
  readonly showCode?: (prompt: {
    userCode: string;
    verificationUri: string;
    verificationUriComplete?: string;
    expiresAt?: number;
  }) => void;
  /** Cancel a dashboard sign-in; no late completion may save tokens. */
  readonly signal?: AbortSignal;
  /** PKCE: open (or print) the provider's sign-in page. */
  readonly openUrl?: (url: string) => void | Promise<void>;
  /** PKCE: how long to wait for the browser redirect. Default 5 minutes. */
  readonly timeoutMs?: number;
  /** Keychain for a dynamic registration (record `<id>-client`). Needed when `oauth.registration` is `dynamic`. */
  readonly store?: TokenStore;
}

const DEVICE_GRANT = 'urn:ietf:params:oauth:grant-type:device_code';
const base64url = (buf: Buffer): string => buf.toString('base64url');
const sleepFor = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));
const cancelled = (): Error => new Error('Sign-in cancelled');
const throwIfCancelled = (signal?: AbortSignal): void => {
  if (signal?.aborted === true) throw cancelled();
};
function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal === undefined) return sleepFor(ms);
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(cancelled());
    };
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/** RFC 8628 device authorization grant. */
export async function signInDeviceCode(oauth: OAuthClient, deps: SignInDeps = {}): Promise<TokenSet> {
  const fetch = deps.fetch ?? defaultFetch;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? sleepFor;
  if (oauth.deviceUrl === undefined) throw new Error('device-code sign-in needs "deviceUrl"');
  const d = await postForm(
    fetch,
    oauth.deviceUrl,
    {
      client_id: oauth.clientId,
      ...(oauth.scopes !== undefined && oauth.scopes.length > 0 ? { scope: oauth.scopes.join(' ') } : {}),
    },
    deps.signal
  );
  const deviceCode = d['device_code'];
  const userCode = d['user_code'];
  const verificationUri = d['verification_uri'];
  if (typeof deviceCode !== 'string' || typeof userCode !== 'string' || typeof verificationUri !== 'string') {
    throw new OAuthError('invalid_response', 'no device_code / user_code / verification_uri');
  }
  const complete = d['verification_uri_complete'];
  const deadline = now() + (typeof d['expires_in'] === 'number' ? d['expires_in'] : 900) * 1000;
  deps.showCode?.({
    userCode,
    verificationUri,
    ...(typeof complete === 'string' ? { verificationUriComplete: complete } : {}),
    expiresAt: deadline,
  });
  let interval = (typeof d['interval'] === 'number' ? d['interval'] : 5) * 1000;
  while (now() < deadline) {
    throwIfCancelled(deps.signal);
    await (deps.signal === undefined ? sleep(interval) : sleepAbortable(interval, deps.signal));
    try {
      const form = { grant_type: DEVICE_GRANT, device_code: deviceCode, client_id: oauth.clientId };
      return await tokenRequest(fetch, oauth.tokenUrl, form, now(), undefined, deps.signal);
    } catch (err) {
      if (err instanceof OAuthError && err.code === 'authorization_pending') continue;
      if (err instanceof OAuthError && err.code === 'slow_down') {
        interval += 5000;
        continue;
      }
      throw err;
    }
  }
  throw new OAuthError('expired_token', 'the device code expired before sign-in finished');
}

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
      const stateOk = state === undefined || url.searchParams.get('state') === state;
      const ok = url.searchParams.get('code') !== null && stateOk;
      res
        .writeHead(ok ? 200 : 400, { 'content-type': 'text/plain' })
        .end(ok ? 'Signed in to UAS. You can close this tab.' : 'Sign-in failed. You can close this tab.');
      clearTimeout(timer);
      server.close();
      if (ok) resolve({ query: url.searchParams, redirectUri });
      // `error=` is only believed after `state` matched: a stray local request must not abort the sign-in.
      else reject(new OAuthError(stateOk ? (url.searchParams.get('error') ?? 'state_mismatch') : 'state_mismatch'));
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
    const params = {
      callback_url: redirectUri,
      code_challenge: challenge,
      code_challenge_method: 'S256',
      ...oauth.extraParams,
    };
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

/** Sign in with the adapter's method. Refuses a disabled adapter. */
export function signIn(adapter: SubscriptionAdapter, deps: SignInDeps = {}): Promise<TokenSet> {
  const reason = disabledReason(adapter);
  const oauth = adapter.oauth;
  if (reason !== undefined || oauth === undefined) {
    return Promise.reject(new Error(`${adapter.name}: ${reason ?? 'disabled'}`));
  }
  if (adapter.method === 'device-code') return signInDeviceCode(oauth, deps);
  if (adapter.method === 'key-exchange') return signInKeyExchange(oauth, deps);
  return oauth.registration === 'dynamic' ? signInDynamic(adapter, oauth, deps) : signInPkce(oauth, deps);
}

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
    oauth.revokeUrl ??
    (oauth.discoveryUrl !== undefined ? await revocationEndpoint(fetch, oauth.discoveryUrl) : undefined);
  if (url === undefined) return;
  const [token, hint] =
    tokens.refreshToken !== undefined ? [tokens.refreshToken, 'refresh_token'] : [tokens.accessToken, 'access_token'];
  await postForm(fetch, url, { token, token_type_hint: hint, client_id: tokens.clientId ?? oauth.clientId });
}

// ── Auth (IN-014 seam) ───────────────────────────────────────────────────

/** Refresh this long before the access token expires. */
const REFRESH_MARGIN_MS = 60_000;

/** `ProviderAuth` for a signed-in plan. Call `ensureFresh()` before each request. */
export class SubscriptionAuth implements ProviderAuth {
  readonly kind: AuthKind = 'subscription';
  private tokens: TokenSet | undefined;
  private inflight: Promise<void> | undefined;

  constructor(
    readonly adapter: SubscriptionAdapter,
    private readonly store: TokenStore,
    private readonly deps: { readonly fetch?: FetchFn; readonly now?: () => number } = {}
  ) {}

  headers(): Record<string, string> {
    if (this.tokens === undefined) throw new Error(this.notSignedIn());
    return { authorization: `Bearer ${this.tokens.accessToken}` };
  }

  /**
   * Load the tokens from the keychain and refresh them when they are (about to be) expired.
   * Single-flight: the refresh token rotates, so callers inside the window share one refresh.
   */
  ensureFresh(): Promise<void> {
    return (this.inflight ??= this.refresh().finally(() => {
      this.inflight = undefined;
    }));
  }

  private async refresh(): Promise<void> {
    this.tokens = await this.store.get(this.adapter.id);
    if (this.tokens === undefined) throw new Error(this.notSignedIn());
    const now = (this.deps.now ?? Date.now)();
    const expiresAt = this.tokens.expiresAt;
    if (expiresAt === undefined || expiresAt - REFRESH_MARGIN_MS > now) return;
    const oauth = this.adapter.oauth;
    const used = this.tokens.refreshToken;
    try {
      if (oauth === undefined) throw new OAuthError('invalid_grant', 'no OAuth client');
      const fresh = await refreshTokens(oauth, this.tokens, this.deps.fetch ?? defaultFetch, now);
      await this.store.set(this.adapter.id, fresh);
      this.tokens = fresh;
    } catch (err) {
      this.tokens = undefined;
      const code = err instanceof OAuthError ? err.code : '';
      if (code === 'invalid_grant' || code === 'refresh_token_reused') {
        // Another process may have rotated the token first: its tokens are good, so use them.
        const stored = await this.store.get(this.adapter.id).catch(() => undefined);
        if (stored !== undefined && stored.refreshToken !== used) {
          this.tokens = stored;
          return;
        }
      }
      // A dead grant: delete it, so the next call asks for sign-in instead of failing the same way.
      if (code === 'invalid_grant' || code === 'refresh_token_reused' || code === 'invalid_client') {
        await this.store.delete(this.adapter.id).catch(() => undefined);
      }
      if (code === 'invalid_client') {
        const registration = await readRegistration(this.store, this.adapter.id).catch(() => undefined);
        if (registration !== undefined)
          await saveRegistration(this.store, this.adapter.id, { hostId: registration.hostId });
      }
      const why = err instanceof OAuthError ? err.message : 'refresh failed';
      throw new Error(`${this.adapter.name}: sign-in expired (${why}). Run: uas auth login ${this.adapter.id}`);
    }
  }

  /** Never serialize or print the tokens. */
  toJSON(): Record<string, string> {
    return { kind: this.kind, subscription: this.adapter.id };
  }
  [inspect.custom](): string {
    return `SubscriptionAuth(${this.adapter.id})`;
  }

  private notSignedIn(): string {
    return `Not signed in to ${this.adapter.name}. Run: uas auth login ${this.adapter.id}`;
  }
}

// ── Quota + provider wrapper ─────────────────────────────────────────────

export interface QuotaLimit {
  readonly requests?: number;
  readonly tokens?: number;
  readonly windowMs: number;
}

export interface QuotaStatus {
  readonly exhausted: boolean;
  readonly requestsLeft?: number;
  readonly tokensLeft?: number;
  /** Epoch ms when the window resets (after first use). */
  readonly resetsAt?: number;
}

/**
 * Usage against a plan's limit in a fixed window that starts at first use.
 * ponytail: per-process counts; the provider's 429 is the real backstop.
 * Persist to storage if short CLI runs must share one window.
 */
export class PlanQuota {
  private start: number | undefined;
  private requests = 0;
  private tokens = 0;
  private blockedUntil = 0;

  constructor(
    readonly limit: QuotaLimit,
    private readonly now: () => number = Date.now
  ) {}

  record(usage: { inputTokens: number; outputTokens: number }): void {
    this.roll();
    this.requests += 1;
    this.tokens += usage.inputTokens + usage.outputTokens;
  }

  /** The provider said the limit is reached: stop until the window resets. */
  markExhausted(): void {
    this.roll();
    this.blockedUntil = (this.start ?? this.now()) + this.limit.windowMs;
  }

  status(): QuotaStatus {
    this.roll();
    const { requests, tokens } = this.limit;
    const requestsLeft = requests !== undefined ? Math.max(0, requests - this.requests) : undefined;
    const tokensLeft = tokens !== undefined ? Math.max(0, tokens - this.tokens) : undefined;
    return {
      exhausted: this.now() < this.blockedUntil || requestsLeft === 0 || tokensLeft === 0,
      ...(requestsLeft !== undefined ? { requestsLeft } : {}),
      ...(tokensLeft !== undefined ? { tokensLeft } : {}),
      ...(this.start !== undefined ? { resetsAt: this.start + this.limit.windowMs } : {}),
    };
  }

  private roll(): void {
    const t = this.now();
    if (this.start === undefined || t >= this.start + this.limit.windowMs) {
      this.start = t;
      this.requests = 0;
      this.tokens = 0;
    }
  }
}

const providerError = (code: ProviderError['code'], message: string, retryable: boolean): ProviderError => ({
  code,
  message,
  retryable,
});
const isRateLimit = (err: unknown): boolean =>
  typeof err === 'object' && err !== null && (err as { code?: unknown }).code === 'rateLimit';

/** A plan as a router provider: flat cost, quota-aware, fresh tokens per call. */
export class SubscriptionProvider implements ProviderAdapter {
  readonly billing = 'flat' as const;
  readonly id: string;
  readonly name: string;

  constructor(
    private readonly inner: ProviderAdapter,
    private readonly auth: SubscriptionAuth,
    readonly quota: PlanQuota
  ) {
    this.id = auth.adapter.id;
    this.name = auth.adapter.name;
  }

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

  private async before(): Promise<void> {
    const quota = this.quota.status();
    if (quota.exhausted) {
      const when = quota.resetsAt !== undefined ? ` until ${new Date(quota.resetsAt).toISOString()}` : '';
      throw providerError('rateLimit', `${this.name}: plan limit reached${when}`, true);
    }
    try {
      await this.auth.ensureFresh();
    } catch (err) {
      throw providerError('auth', err instanceof Error ? err.message : String(err), false);
    }
  }
}
