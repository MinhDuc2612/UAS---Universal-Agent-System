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
    const { fetch, calls } = mockFetch([
      jsonResponse({ access_token: 'new', refresh_token: 'rt-new', expires_in: 3600 }),
    ]);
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

  it('a fake error=invalid_client with the wrong state is a bad state and keeps the saved registration', async () => {
    const store = new MemoryTokenStore();
    await store.set('dyn-client', { accessToken: 'urn:uuid:x', clientId: 'oaiapp_123' });
    const { fetch } = mockFetch([]);
    const openUrl = async (url: string): Promise<void> => {
      const back = new URL(new URL(url).searchParams.get('redirect_uri')!);
      back.searchParams.set('error', 'invalid_client');
      back.searchParams.set('state', 'forged');
      await globalThis.fetch(back);
    };
    await expect(signIn(PLAN, { fetch, store, openUrl, now: () => 0 })).rejects.toThrow('state_mismatch');
    expect((await store.get('dyn-client'))?.clientId).toBe('oaiapp_123');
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
