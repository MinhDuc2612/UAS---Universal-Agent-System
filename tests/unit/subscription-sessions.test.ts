import { describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { FetchFn } from '../../src/intelligence/providers/http.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';

const config = UasConfigSchema.parse({
  subscriptions: {
    testplan: {
      baseUrl: 'https://llm.example/v1',
      method: 'device-code',
      clientId: 'client',
      tokenUrl: 'https://auth.example/token',
      deviceUrl: 'https://auth.example/device',
      revokeUrl: 'https://auth.example/revoke',
      terms: 'allowed',
    },
  },
});

describe('dashboard subscription sessions', () => {
  it('returns only the code, completes into the keychain, revokes and deletes on logout', async () => {
    const store = new MemoryTokenStore();
    let finish!: () => void;
    const tokenResponse = new Promise<Response>((resolve) => {
      finish = () => resolve(Response.json({ access_token: 'never-in-api', refresh_token: 'refresh' }));
    });
    const fetch: FetchFn = async (url) => {
      if (url === 'https://auth.example/device') {
        return Response.json({
          device_code: 'dc',
          user_code: 'CODE-123',
          verification_uri: 'https://auth.example/activate',
          expires_in: 60,
          interval: 0,
        });
      }
      if (url === 'https://auth.example/token') return tokenResponse;
      if (url === 'https://auth.example/revoke') return Response.json({});
      throw new Error(`Unexpected ${url}`);
    };
    const sessions = new SubscriptionSessions(store, fetch);
    const pending = await sessions.start(config, 'testplan');
    expect(pending).toMatchObject({
      state: 'pending',
      userCode: 'CODE-123',
      verificationUrl: 'https://auth.example/activate',
    });
    expect(JSON.stringify(pending)).not.toContain('never-in-api');
    finish();
    await vi.waitFor(async () => expect((await sessions.status('testplan')).state).toBe('signed-in'));
    expect((await store.get('testplan'))?.accessToken).toBe('never-in-api');
    expect(await sessions.logout(config, 'testplan')).toEqual({ state: 'signed-out' });
    expect(await store.get('testplan')).toBeUndefined();
    await sessions.close();
  });

  it('refuses locked plans before any OAuth call', async () => {
    const sessions = new SubscriptionSessions(new MemoryTokenStore(), async () => {
      throw new Error('must not fetch');
    });
    await expect(sessions.start(config, 'claude')).rejects.toMatchObject({ status: 409 });
    await sessions.close();
  });
});
