/**
 * UAS — Native API integration (IP-004).
 *
 * Wires a real `UasApiServer` (node:http) over a composed runtime with a mock
 * provider and drives it through the typed SDK (`createUasClient`). Proves the
 * REST + SSE surface end to end:
 *
 * - health / status / providers / models / 404
 * - POST /tasks → 202 handle, then SSE stream yields a `result` with finalText
 * - session persistence (list + read by id)
 * - memory search
 * - Bearer auth (401 without, 200 with; /health stays open)
 *
 * NO network beyond loopback, NO live keys — the inference engine is a mock.
 */
import { once } from 'node:events';
import { request } from 'node:http';
import { connect } from 'node:net';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { createUasClient, type TaskStreamEvent } from '../../../src/interop/api/client.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

async function makeRuntime(): Promise<{ runtime: UasRuntime; root: string }> {
  const root = await mkdtemp(join(tmpdir(), 'uas-api-int-'));
  const storage = createStorage({ backend: 'memory' });
  const runtime = createRuntime({
    provider: mockProvider({ responses: [textResponse('api-done')] }),
    cwd: root,
    storage,
    memoryRoot: join(root, 'memory'),
  });
  return { runtime, root };
}

describe('IP-004 integration: UasApiServer + typed SDK', () => {
  let runtime: UasRuntime;
  let root: string;

  beforeEach(async () => {
    ({ runtime, root } = await makeRuntime());
  });
  afterEach(async () => {
    runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  it('stops soon, also while a browser holds a connection that never sends a request', async () => {
    const server = new UasApiServer({ runtime });
    const socket = connect(await server.listen(), '127.0.0.1');
    await once(socket, 'connect');
    await new Promise((r) => setTimeout(r, 50)); // now the server has accepted it
    await server.close(); // hangs past the test's time limit when it waits for that connection
    socket.destroy();
  });

  it('serves /health (open, no auth)', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const client = createUasClient({ baseUrl: server.baseUrl(port) });
    const health = await client.health();
    expect(health.status).toBe('ok');
    expect(typeof health.uptime).toBe('number');
    await server.close();
  });

  it('serves /api/v1/status with cwd, providers, and counts', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const client = createUasClient({ baseUrl: server.baseUrl(port) });
    const status = await client.status();
    expect(status.cwd).toBe(root);
    expect(Array.isArray(status.providers)).toBe(true);
    expect(status.sessions).toBe(0);
    expect(status.tasks).toBe(0);
    expect(status.activeTasks).toBe(0);
    await server.close();
  });

  it('serves /api/v1/providers and /api/v1/models', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const client = createUasClient({ baseUrl: server.baseUrl(port) });
    const providers = await client.providers();
    expect(Array.isArray(providers.providers)).toBe(true);
    const models = await client.models();
    expect(Array.isArray(models.models)).toBe(true);
    await server.close();
  });

  it('serves /api/v1/resources: a live CPU and memory snapshot', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const body = (await (await fetch(`${server.baseUrl(port)}/api/v1/resources`)).json()) as {
      at: number;
      memory: { total: number; free: number; used: number };
      cpu: { cores: number; loadAvg: number[] };
    };
    expect(typeof body.at).toBe('number');
    expect(body.memory.total).toBeGreaterThan(0);
    expect(body.memory.used).toBeGreaterThan(0);
    expect(body.cpu.cores).toBeGreaterThan(0);
    expect(body.cpu.loadAvg).toHaveLength(3);
    await server.close();
  });

  it('GET /api/v1/models returns the price table of the config (Phase 7b, CC-023)', async () => {
    const prices = { 'anthropic:claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 } };
    const priced = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      config: { ...runtime.config, prices },
    });
    const server = new UasApiServer({ runtime: priced });
    const port = await server.listen();
    const body = (await (await fetch(`${server.baseUrl(port)}/api/v1/models`)).json()) as { prices: unknown };
    expect(body.prices).toEqual(prices);
    await server.close();
    priced.close();
  });

  it('serves /api/v1/compat with a matrix, gaps, and summary (IP-010)', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const res = await fetch(`${server.baseUrl(port)}/api/v1/compat`);
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      runtime: { id: string; version: string };
      models: unknown[];
      editors: unknown[];
      matrix: unknown[][];
      gaps: unknown[];
      summary: { compatible: number; degraded: number; incompatible: number; total: number };
    };
    expect(body.runtime.id).toBe('uas');
    expect(body.models.length).toBeGreaterThan(0);
    expect(body.editors.length).toBeGreaterThan(0);
    // The matrix is a grid: rows = models, columns = editors.
    expect(body.matrix.length).toBe(body.models.length);
    for (const row of body.matrix) expect(row.length).toBe(body.editors.length);
    // The summary is consistent with the matrix size.
    expect(body.summary.total).toBe(body.models.length * body.editors.length);
    // Gaps are surfaced (the P1 adapters are not implemented → adapter gaps).
    expect(body.gaps.length).toBeGreaterThan(0);
    await server.close();
  });

  it('returns 404 for an unknown path', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const res = await fetch(`${server.baseUrl(port)}/api/v1/nope`);
    expect(res.status).toBe(404);
    await server.close();
  });

  it('runs a task (202) and streams the result over SSE', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const client = createUasClient({ baseUrl: server.baseUrl(port) });

    const handle = await client.runTask({ task: 'do the thing' });
    expect(handle.taskId).toBeTruthy();
    expect(handle.stream).toBe(`/api/v1/tasks/${handle.taskId}/stream`);

    const events: TaskStreamEvent[] = [];
    for await (const event of client.streamTask(handle.taskId)) {
      events.push(event);
    }
    const result = events.find((e) => e.type === 'result');
    expect(result).toBeDefined();
    if (result?.type === 'result') {
      expect(result.result.finalText).toBe('api-done');
      expect(result.result.ok).toBe(true);
    }
    expect(events.some((e) => e.type === 'done')).toBe(true);
    await server.close();
  });

  it('persists the session and lists/reads it', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const client = createUasClient({ baseUrl: server.baseUrl(port) });

    const handle = await client.runTask({ task: 'remember this' });
    const events: TaskStreamEvent[] = [];
    for await (const event of client.streamTask(handle.taskId)) events.push(event);
    const result = events.find((e) => e.type === 'result');
    const sessionId = result?.type === 'result' ? result.result.sessionId : undefined;
    expect(sessionId).toBeTruthy();

    const list = await client.sessions();
    expect(list.sessions.length).toBeGreaterThan(0);
    expect(list.sessions.some((s) => s.id === sessionId)).toBe(true);

    if (sessionId !== undefined) {
      const one = await client.session(sessionId);
      expect(one.session).toBeTruthy();
    }
    await server.close();
  });

  it('searches the memory vault', async () => {
    runtime.memory.save({ title: 'Deployment notes', body: 'deploy with the blue-green strategy' });
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const client = createUasClient({ baseUrl: server.baseUrl(port) });
    const { results } = await client.memory('deploy');
    expect(results.length).toBeGreaterThan(0);
    expect(results.some((r) => r.memory.title === 'Deployment notes')).toBe(true);
    await server.close();
  });

  it('enforces Bearer auth (401 without, 200 with; /health open)', async () => {
    const server = new UasApiServer({ runtime, apiKey: 'sekret' });
    const port = await server.listen();
    const base = server.baseUrl(port);

    // No token → 401 on a protected route.
    const unauth = await fetch(`${base}/api/v1/status`);
    expect(unauth.status).toBe(401);

    // /health stays open without a token.
    const open = await fetch(`${base}/health`);
    expect(open.status).toBe(200);

    // With the token → 200.
    const client = createUasClient({ baseUrl: base, apiKey: 'sekret' });
    const status = await client.status();
    expect(status.cwd).toBe(root);
    await server.close();
  });

  // Raw node:http so Host/Origin are sent exactly as a browser or attacker would.
  function raw(
    port: number,
    opts: { method?: string; path: string; headers?: Record<string, string>; body?: string }
  ): Promise<number> {
    return new Promise((resolvePromise, rejectPromise) => {
      const req = request(
        { host: '127.0.0.1', port, method: opts.method ?? 'GET', path: opts.path, headers: opts.headers },
        (res) => {
          res.resume();
          resolvePromise(res.statusCode ?? 0);
        }
      );
      req.on('error', rejectPromise);
      req.end(opts.body);
    });
  }

  it('refuses browser attacks: cross-site text/plain POST, foreign Origin, DNS-rebound Host', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const body = JSON.stringify({ task: 'run a shell command' });
    // The exact request a hostile web page can send without a CORS preflight.
    expect(
      await raw(port, {
        method: 'POST',
        path: '/api/v1/tasks',
        headers: { 'content-type': 'text/plain', origin: 'https://evil.example' },
        body,
      })
    ).toBe(403);
    expect(
      await raw(port, { method: 'POST', path: '/api/v1/tasks', headers: { 'content-type': 'text/plain' }, body })
    ).toBe(415);
    expect(await raw(port, { path: '/api/v1/status', headers: { host: `attacker.example:${port}` } })).toBe(403);
    expect(await raw(port, { path: '/api/v1/status', headers: { origin: 'https://evil.example' } })).toBe(403);
    // Same-origin and plain local calls still work.
    expect(await raw(port, { path: '/api/v1/status', headers: { origin: `http://127.0.0.1:${port}` } })).toBe(200);
    expect(await raw(port, { path: '/api/v1/status', headers: { host: `localhost:${port}` } })).toBe(200);
    expect(runtime.tasks.listTasks()).toHaveLength(0);
    await server.close();
  });

  it('returns 400 for bad JSON and 413 for an oversized body', async () => {
    const server = new UasApiServer({ runtime });
    const port = await server.listen();
    const json = { 'content-type': 'application/json' };
    expect(await raw(port, { method: 'POST', path: '/api/v1/tasks', headers: json, body: '{oops' })).toBe(400);
    expect(await raw(port, { method: 'POST', path: '/api/v1/tasks', headers: json, body: '[1]' })).toBe(400);
    const big = JSON.stringify({ task: 'x'.repeat(1024 * 1024 + 10) });
    expect(await raw(port, { method: 'POST', path: '/api/v1/tasks', headers: json, body: big }).catch(() => 413)).toBe(
      413
    );
    await server.close();
  });

  it('will not listen on a network address without an apiKey', async () => {
    await expect(new UasApiServer({ runtime, host: '0.0.0.0' }).listen()).rejects.toThrow('without an apiKey');
  });
});
