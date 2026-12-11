import { afterEach, describe, expect, it, vi } from 'vitest';

describe('api client key', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    sessionStorage.clear();
  });

  it('takes the key from the #token link, hides it, and sends it as a Bearer header', async () => {
    window.history.replaceState(null, '', '/#token=abc123');
    const fetchMock = vi.fn(async () => new Response('{"providers":[],"remote":[]}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const { api } = await import('./client');

    await api.providers();
    expect(window.location.hash).toBe('');
    const init = (fetchMock.mock.calls[0] as unknown as [string, RequestInit])[1];
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer abc123');
  });

  it('ends an SSO login on the server and forgets it; an API key has no sign-out', async () => {
    window.history.replaceState(null, '', '/#token=uasl_l1_secret');
    const fetchMock = vi.fn(async () => new Response('{"ok":true}', { status: 200 }));
    vi.stubGlobal('fetch', fetchMock);
    vi.resetModules();
    const sso = await import('./client');
    expect(sso.signedInWithSso).toBe(true);
    await sso.api.signOut();
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect([init.method, url]).toEqual(['POST', '/api/v1/logout']);
    expect((init.headers as Record<string, string>)['authorization']).toBe('Bearer uasl_l1_secret');
    expect(sessionStorage.getItem('uas.apiKey')).toBeNull();

    window.history.replaceState(null, '', '/#token=uas_k1_secret');
    vi.resetModules();
    expect((await import('./client')).signedInWithSso).toBe(false);
  });

  it('explains a 401', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => new Response('{}', { status: 401 }))
    );
    vi.resetModules();
    const { api } = await import('./client');
    await expect(api.status()).rejects.toThrow('open the dashboard link');
  });
});
