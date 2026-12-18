import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, updateGlobalConfig } from '../../src/infrastructure/config/index.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { buildProviderRouter, createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';

const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function endpoint(): Promise<{ url: string; server: Server; authorizations: string[] }> {
  const authorizations: string[] = [];
  const server = createServer((req, res) => {
    authorizations.push(String(req.headers.authorization ?? ''));
    if (req.url === '/v1/models') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ data: [{ id: 'a-1' }, { id: 'b-2' }] }));
      return;
    }
    let raw = '';
    req.on('data', (chunk: Buffer) => (raw += chunk.toString()));
    req.on('end', () => {
      const model = String((JSON.parse(raw || '{}') as { model?: string }).model);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          id: 'chat-1',
          model,
          choices: [{ message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
          usage: { prompt_tokens: 1, completion_tokens: 1 },
        })
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  cleanups.push(() => new Promise<void>((resolve) => void server.close(() => resolve())));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server, authorizations };
}

describe('dashboard provider setup', () => {
  it('discovers, saves without a JSON secret, reloads, and works after a restart', async () => {
    const root = mkdtempSync(join(tmpdir(), 'uas-provider-setup-'));
    cleanups.push(() => rmSync(root, { recursive: true, force: true }));
    const configDir = join(root, 'global');
    const homeDir = join(root, 'home');
    updateGlobalConfig(configDir, { homeDir });
    const config = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    const runtime: UasRuntime = createRuntime({
      provider: buildProviderRouter(config),
      config,
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    cleanups.push(() => runtime.close());
    const server = new UasApiServer({ runtime, port: 0, apiKey: 'local-test-key', configDir });
    const port = await server.listen();
    cleanups.push(() => server.close());
    const base = server.baseUrl(port);
    const remote = await endpoint();
    const call = async (path: string, body: unknown): Promise<Response> =>
      fetch(`${base}${path}`, {
        method: 'POST',
        headers: { authorization: 'Bearer local-test-key', 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });

    const tested = await call('/api/v1/providers/test', {
      providerId: 'nim',
      baseUrl: `${remote.url}/v1`,
      apiKey: 'fake-provider-secret',
    });
    expect(tested.status).toBe(200);
    expect(await tested.json()).toEqual({ models: ['a-1', 'b-2'] });
    expect(remote.authorizations[0]).toBe('Bearer fake-provider-secret');

    const saved = await call('/api/v1/providers', {
      providerId: 'nim',
      newProvider: true,
      name: 'UAS',
      baseUrl: `${remote.url}/v1`,
      apiKey: 'fake-provider-secret',
      models: ['a-1'],
      makeDefault: true,
    });
    expect(saved.status).toBe(200);
    expect(await saved.json()).toEqual({ ok: true, providerId: 'nim', models: ['a-1'], restartRequired: false });
    const json = readFileSync(join(configDir, 'config.json'), 'utf8');
    expect(json).not.toContain('fake-provider-secret');
    expect(JSON.parse(json)).toMatchObject({
      defaultModel: 'a-1',
      providers: { nim: { name: 'UAS', enabled: true, apiKeyEnv: 'UAS_NIM_API_KEY', models: ['a-1'] } },
      routes: [{ match: 'a-1', provider: 'nim' }],
    });
    expect(readFileSync(join(configDir, '.env'), 'utf8')).toContain('fake-provider-secret');

    expect((await runtime.listModels()).some((m) => m.id === 'a-1' && m.provider === 'nim')).toBe(true);
    const reply = await runtime.engine.chat({
      model: 'a-1',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'Hi' }] }],
    });
    expect(reply.content).toEqual([{ type: 'text', text: 'ok' }]);

    const added = await call('/api/v1/providers', { providerId: 'nim', models: ['b-2'] });
    expect(added.status).toBe(200);
    expect(await added.json()).toMatchObject({ models: ['a-1', 'b-2'] });
    const restarted = loadConfig({ cwd: root, globalDir: configDir, env: {} });
    expect(restarted.providers['nim']).toMatchObject({ apiKeyRuntime: 'fake-provider-secret', models: ['a-1', 'b-2'] });
    expect(
      loadConfig({ cwd: root, globalDir: configDir, env: { UAS_NIM_API_KEY: 'shell-wins' } }).providers['nim']
    ).toMatchObject({
      apiKeyRuntime: 'shell-wins',
    });
  });
});
