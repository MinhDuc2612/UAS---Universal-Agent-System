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
});
