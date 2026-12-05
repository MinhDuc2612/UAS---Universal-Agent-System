/**
 * UAS — Dashboard integration (CC-002, M10).
 *
 * Proves the dashboard is served by the UAS API server and that the core API
 * endpoints it depends on are reachable from the same origin:
 *
 * - the server serves the built dashboard's `index.html` at `/`
 * - static assets (e.g. `/assets/*.js`) are served with the right content type
 * - SPA fallback: unknown non-API paths serve `index.html`
 * - path traversal is blocked (a request for `../secret` is not served)
 * - `/health` and `/api/v1/status` (the endpoints the views call) are reachable
 *
 * NO network beyond loopback, NO live keys — the inference engine is a mock and
 * the static files are a synthetic `dashboard/dist` in a temp dir.
 */
import { mkdtemp, rm, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

const INDEX_HTML =
  '<!doctype html><html><head><title>UAS Dashboard</title></head><body><div id="root"></div></body></html>';

async function makeRuntime(): Promise<{ runtime: UasRuntime; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'uas-dash-int-'));
  const storage = createStorage({ backend: 'memory' });
  const runtime = createRuntime({
    provider: mockProvider({ responses: [textResponse('dash-done')] }),
    cwd: root,
    storage,
    memoryRoot: join(root, 'memory'),
  });
  return { runtime, root };
}

/** A synthetic `dashboard/dist`: index.html + one asset + a secret outside it. */
async function makeStaticDir(root: string): Promise<string> {
  const dist = join(root, 'dist');
  await mkdir(join(dist, 'assets'), { recursive: true });
  await writeFile(join(dist, 'index.html'), INDEX_HTML);
  await writeFile(join(dist, 'assets', 'index-abc.js'), 'console.log("uas");');
  // A file that must never be reachable via path traversal.
  await writeFile(join(root, 'secret.txt'), 'top-secret');
  return dist;
}

describe('CC-002 integration: dashboard served by the UAS API', () => {
  let runtime: UasRuntime;
  let root: string;
  let dist: string;
  let server: UasApiServer;
  let base: string;

  beforeEach(async () => {
    ({ runtime, root } = await makeRuntime());
    dist = await makeStaticDir(root);
    server = new UasApiServer({ runtime, port: 0, staticDir: dist });
    const port = await server.listen();
    base = server.baseUrl(port);
  });

  afterEach(async () => {
    await server.close();
    runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  it('serves the dashboard index.html at /', async () => {
    const res = await fetch(`${base}/`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    const body = await res.text();
    expect(body).toContain('UAS Dashboard');
    expect(body).toContain('id="root"');
  });

  it('serves a static asset with the correct content type', async () => {
    const res = await fetch(`${base}/assets/index-abc.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/javascript');
    expect(await res.text()).toContain('console.log');
  });

  it('falls back to index.html for unknown non-API paths (SPA routing)', async () => {
    const res = await fetch(`${base}/some/client/route`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('text/html');
    expect(await res.text()).toContain('UAS Dashboard');
  });

  it('blocks path traversal out of the static dir', async () => {
    // `fetch` normalizes `/../secret.txt` to `/secret.txt` before sending, so a
    // raw HTTP request is needed to send the literal traversal path. The
    // security property: the sibling secret.txt is never served (the path is
    // confined to the static dir; a normalized unknown path falls back to
    // index.html, never to the secret).
    const port = Number(new URL(base).port);
    const body = await new Promise<string>((resolvePromise, rejectPromise) => {
      const req = httpRequest({ host: '127.0.0.1', port, path: '/../secret.txt', method: 'GET' }, (res) => {
        let data = '';
        res.on('data', (c) => (data += c));
        res.on('end', () => resolvePromise(data));
      });
      req.on('error', rejectPromise);
      req.end();
    });
    expect(body).not.toContain('top-secret');
  });

  it('with an API key: the dashboard page opens, the API needs the key', async () => {
    const keyed = new UasApiServer({ runtime, port: 0, staticDir: dist, apiKey: 'k-123' });
    const keyedBase = keyed.baseUrl(await keyed.listen());
    try {
      expect((await fetch(`${keyedBase}/`)).status).toBe(200);
      expect((await fetch(`${keyedBase}/api/v1/status`)).status).toBe(401);
      const ok = await fetch(`${keyedBase}/api/v1/status`, { headers: { authorization: 'Bearer k-123' } });
      expect(ok.status).toBe(200);
    } finally {
      await keyed.close();
    }
  });

  it('answers an unknown API path with a JSON 404, not the dashboard page', async () => {
    const res = await fetch(`${base}/api/v1/nope`);
    expect(res.status).toBe(404);
    expect(res.headers.get('content-type')).toContain('application/json');
  });

  it('lists which providers send data off this machine', async () => {
    const body = (await (await fetch(`${base}/api/v1/providers`)).json()) as {
      providers: string[];
      remote: string[];
    };
    // The mock provider has no known endpoint, so it counts as remote.
    expect(body.remote).toEqual(body.providers);
  });

  it('keeps /health and /api/v1/status reachable from the same origin', async () => {
    const health = (await (await fetch(`${base}/health`)).json()) as { status: string };
    expect(health.status).toBe('ok');

    const status = (await (await fetch(`${base}/api/v1/status`)).json()) as {
      cwd: string;
      providers: unknown[];
      sessions: number;
    };
    expect(status.cwd).toBe(root);
    expect(Array.isArray(status.providers)).toBe(true);
    expect(typeof status.sessions).toBe('number');
  });
});
