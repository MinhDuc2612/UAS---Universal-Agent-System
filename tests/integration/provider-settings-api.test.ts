import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { buildProviderRouter, createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { SubscriptionSessions } from '../../src/interop/api/subscriptions.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { requiredPermission } from '../../src/security/identity.js';
import { MemoryTokenStore } from '../../src/security/token-store.js';

const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

describe('provider settings API', () => {
  it('switches providers, edits everyday settings, and saves keys without returning them', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-settings-api-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config: { ...config, homeDir: join(root, 'home') },
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanup.push(() => runtime.close());
    const remote: Server = createServer((req, res) => {
      res.writeHead(req.headers.authorization === 'Bearer good-key' ? 200 : 401, {
        'content-type': 'application/json',
      });
      res.end(JSON.stringify({ data: [{ id: 'local-model' }] }));
    });
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => void remote.close(() => resolve())));
    const remoteUrl = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/v1`;
    const server = new UasApiServer({ runtime, port: 0, apiKey: 'settings-key', configDir });
    const port = await server.listen();
    cleanup.push(() => server.close());
    const base = server.baseUrl(port);
    const call = async (method: string, path: string, body?: unknown): Promise<Response> =>
      fetch(`${base}${path}`, {
        method,
        headers: { authorization: 'Bearer settings-key', 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });

    const initial = await call('GET', '/api/v1/settings');
    expect(initial.status).toBe(200);
    const settings = (await initial.json()) as { providers: Array<Record<string, unknown>> };
    expect(settings.providers.find((row) => row.id === 'ollama')).toMatchObject({ enabled: false });
    expect(settings.providers.find((row) => row.id === 'claude')).toMatchObject({ locked: true });
    expect(JSON.stringify(settings)).not.toContain('good-key');

    expect((await call('POST', '/api/v1/settings/providers/ollama', { enabled: true })).status).toBe(200);
    expect(runtime.listProviders()).toEqual(['ollama']);
    expect((await call('POST', '/api/v1/settings', { defaultModel: 'local-model', spendingLimit: 2.5 })).status).toBe(
      200
    );
    expect(runtime.config).toMatchObject({ defaultModel: 'local-model', spendingLimit: { perTaskUsd: 2.5 } });

    expect((await call('POST', '/api/v1/settings/providers', { id: 'custom', baseUrl: remoteUrl })).status).toBe(200);
    const put = await call('PUT', '/api/v1/settings/providers/custom/key', { key: 'good-key' });
    expect(put.status).toBe(200);
    const putBody = await put.text();
    expect(JSON.parse(putBody)).toEqual({ works: true });
    expect(putBody).not.toContain('good-key');
    const raw = readFileSync(join(configDir, 'config.json'), 'utf8');
    expect(raw).not.toContain('good-key');
    expect(readFileSync(join(configDir, '.env'), 'utf8')).toContain('UAS_CUSTOM_API_KEY=good-key');

    expect((await call('DELETE', '/api/v1/settings/providers/custom/key')).status).toBe(200);
    expect(readFileSync(join(configDir, '.env'), 'utf8')).not.toContain('good-key');
    expect(requiredPermission('POST', '/api/v1/settings')).toBe('admin');
    expect(requiredPermission('PUT', '/api/v1/settings/providers/custom/key')).toBe('admin');
  });

  it('saving an OpenRouter key by hand removes the keychain copy of a sign-in key (D2)', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-settings-api-'));
    cleanup.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const loaded = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const remote: Server = createServer((_req, res) => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [] }));
    });
    await new Promise<void>((resolve) => remote.listen(0, '127.0.0.1', resolve));
    cleanup.push(() => new Promise<void>((resolve) => void remote.close(() => resolve())));
    const url = `http://127.0.0.1:${(remote.address() as AddressInfo).port}/api`;
    const config = { ...loaded, providers: { ...loaded.providers, openrouter: { baseUrl: url } } };
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config: { ...config, homeDir: join(root, 'home') },
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanup.push(() => runtime.close());
    const store = new MemoryTokenStore();
    await store.set('openrouter', { accessToken: 'sk-or-keychain' });
    const server = new UasApiServer({
      runtime,
      port: 0,
      apiKey: 'settings-key',
      configDir,
      subscriptionSessions: new SubscriptionSessions(store),
    });
    const port = await server.listen();
    cleanup.push(() => server.close());

    const put = await fetch(`${server.baseUrl(port)}/api/v1/settings/providers/openrouter/key`, {
      method: 'PUT',
      headers: { authorization: 'Bearer settings-key', 'content-type': 'application/json' },
      body: JSON.stringify({ key: 'sk-or-new' }),
    });
    expect(put.status).toBe(200);
    expect(await put.text()).not.toContain('sk-or-new');
    expect(readFileSync(join(configDir, '.env'), 'utf8')).toContain('=sk-or-new');
    expect(await store.get('openrouter')).toBeUndefined();
  });
});
