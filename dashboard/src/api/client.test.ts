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
