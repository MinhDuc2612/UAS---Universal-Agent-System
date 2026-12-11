/**
 * UAS — Shared model servers with tenant isolation (IF-014) and
 * permission-aware team caching (IN-018).
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import {
  engineMeter,
  openAiForwarder,
  TenantError,
  TenantRegistry,
  type TenantModel,
} from '../../src/infrastructure/tenancy.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { TeamCache, withTeamCache, type CacheContext } from '../../src/intelligence/team-cache.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { IdentityStore } from '../../src/security/identity.js';
import { KillSwitch } from '../../src/security/kill-switch.js';
import { mockProvider, textResponse } from '../unit/runtime/mock-provider.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-tenancy-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const req = (text: string, extra: Partial<ChatRequest> = {}): ChatRequest => ({
  model: 'm',
  messages: [{ role: 'user', content: [{ type: 'text', text }] }],
  ...extra,
});

describe('IN-018 permission-aware team cache', () => {
  it('serves a hit only to the same tenant at the same or higher role', async () => {
    let calls = 0;
    const engine = { chat: async () => (calls++, textResponse(`answer ${calls}`)) };
    let ctx: CacheContext = { tenant: 'acme', role: 'developer' };
    const cached = withTeamCache(engine, new TeamCache(), () => ctx);

    await cached.chat(req('q', { requestId: 'a' }));
    await cached.chat(req('q', { requestId: 'b' })); // requestId is not part of the key
    expect(calls).toBe(1);
    ctx = { tenant: 'acme', role: 'admin' };
    await cached.chat(req('q'));
    expect(calls).toBe(1); // higher role: hit
    ctx = { tenant: 'acme', role: 'viewer' };
    await cached.chat(req('q'));
    expect(calls).toBe(2); // lower role: miss; its own answer now sits at viewer level
    ctx = { tenant: 'acme', role: 'developer' };
    expect((await cached.chat(req('q'))).content).toEqual(textResponse('answer 2').content);
    ctx = { tenant: 'globex', role: 'admin' };
    await cached.chat(req('q'));
    expect(calls).toBe(3); // other tenant: never shared
  });

  it('keeps entries in storage: a restart or a second process sees them; over the cap the oldest go', async () => {
    const path = join(root, 'cache.db');
    let calls = 0;
    const engine = { chat: async () => (calls++, textResponse(`answer ${calls}`)) };
    const ctx = (): CacheContext => ({ tenant: 'acme', role: 'developer' });
    const first = createStorage({ backend: 'sqlite', sqlitePath: path });
    await withTeamCache(engine, new TeamCache({ storage: first }), ctx).chat(req('q'));
    first.close();
    const second = createStorage({ backend: 'sqlite', sqlitePath: path }); // the restarted server
    const cache = new TeamCache({ storage: second, maxEntries: 10 });
    expect((await withTeamCache(engine, cache, ctx).chat(req('q'))).content).toEqual(textResponse('answer 1').content);
    expect(calls).toBe(1);
    cache.clear();
    let t = 0;
    const timed = new TeamCache({ storage: second, maxEntries: 10, now: () => ++t });
    for (let i = 0; i < 11; i++) timed.set(ctx(), req(`q${i}`), textResponse(`a${i}`));
    expect(second.keys('team-cache/').length).toBe(9); // cut back to 90 % of the cap
    expect(timed.get(ctx(), req('q10'))).toBeDefined(); // newest kept
    expect(timed.get(ctx(), req('q0'))).toBeUndefined(); // oldest gone
    timed.clear('acme');
    expect(second.keys('team-cache/')).toEqual([]);
    second.close();
  });

  it('skips sampled requests and errors', async () => {
    let calls = 0;
    const engine = {
      chat: async () => (
        calls++,
        { ...textResponse('x'), stopReason: calls === 1 ? ('error' as const) : ('end' as const) }
      ),
    };
    const cached = withTeamCache(engine, new TeamCache(), () => ({ tenant: 't', role: 'admin' }));
    await cached.chat(req('q'));
    await cached.chat(req('q'));
    expect(calls).toBe(2); // the error was not cached
    await cached.chat(req('q', { temperature: 0.7 }));
    await cached.chat(req('q', { temperature: 0.7 }));
    expect(calls).toBe(4);
    // A nested "signal" key is content, not transport: it must change the key.
    const nested = (signal: string): ChatRequest =>
      req('q', {
        tools: [
          { name: 't', description: '', parameters: { type: 'object', properties: { signal: { const: signal } } } },
        ],
      } as Partial<ChatRequest>);
    await cached.chat(nested('SIGTERM'));
    await cached.chat(nested('SIGKILL'));
    expect(calls).toBe(6);
  });

  it('is wired into the runtime behind config cache.team', async () => {
    const provider = mockProvider({ responses: [textResponse('one'), textResponse('two')] });
    const runtime = createRuntime({
      provider,
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit: new AuditLog({ dir: join(root, 'audit') }),
      config: UasConfigSchema.parse({ cache: { team: true } }),
    });
    try {
      const a = await runtime.runTask({ task: 'same', tenant: 'acme', role: 'developer' });
      const b = await runtime.runTask({ task: 'same', tenant: 'acme', role: 'developer' });
      const c = await runtime.runTask({ task: 'same', tenant: 'globex', role: 'developer' });
      expect([a.finalText, b.finalText, c.finalText]).toEqual(['one', 'one', 'two']);
      expect(runtime.teamCache?.hits).toBe(1);
    } finally {
      runtime.close();
    }
  });
});

describe('IF-014 tenant isolation on a shared model server', () => {
  const registry = () =>
    new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root: join(root, 'tenants'),
      defaults: { vramMb: 10_000, memoryMb: 20_000, storageMb: 1, maxConcurrent: 1 },
    });

  it('keeps models and data apart and enforces per-tenant limits', async () => {
    const reg = registry();
    const a = reg.registerModel('acme', { name: 'llama', vramMb: 6000, memoryMb: 8000 }, 'admin-a');
    const big = reg.registerModel('acme', { name: 'big', vramMb: 6000, memoryMb: 8000 }, 'admin-a');
    const pub = reg.registerModel('globex', { name: 'shared', vramMb: 1000, memoryMb: 1000, shared: true }, 'g');

    expect(reg.models('globex').map((m) => m.name)).toEqual(['shared']);
    expect(() => reg.model('globex', a.id)).toThrow(TenantError);
    await expect(reg.run('globex', a.id, async () => 'x')).rejects.toMatchObject({ status: 404 });
    expect(reg.models('acme').map((m) => m.id)).toContain(pub.id);

    reg.load('acme', a.id);
    expect(() => reg.load('acme', big.id)).toThrow(/VRAM limit/); // 12000 > 10000 for acme
    reg.load('globex', pub.id); // globex has its own budget
    expect(reg.usage('acme').vramMb).toBe(6000);
    reg.setLimits('acme', { vramMb: 20_000 }, 'admin-a');
    reg.load('acme', big.id);

    let release!: () => void;
    const first = reg.run('acme', a.id, () => new Promise<void>((r) => (release = r)));
    await expect(reg.run('acme', a.id, async () => 'x')).rejects.toThrow(/concurrency/);
    await expect(reg.run('globex', pub.id, async () => 'ok')).resolves.toBe('ok');
    release();
    await first;

    reg.writeData('acme', 'notes.txt', 'acme secret');
    expect(() => reg.readData('globex', 'notes.txt')).toThrow(); // not in globex's folder
    expect(() => reg.readData('globex', '../acme/notes.txt')).toThrow(/outside/);
    expect(() => reg.writeData('acme', 'big.bin', Buffer.alloc(2 * 1_048_576))).toThrow(/storage limit/);
    expect(() => reg.dir('../x')).toThrow();
  });

  it('isolates tenants over HTTP; admins manage only their own org', async () => {
    const storage = createStorage({ backend: 'memory' });
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const runtime = createRuntime({ provider: mockProvider({ responses: [] }), cwd: root, storage, audit });
    const identity = new IdentityStore({ storage, audit });
    const key = (org: string, role: 'admin' | 'developer' | 'viewer') =>
      identity.createApiKey(identity.createUser({ name: `${org}-${role}`, role, orgId: org }).id).key;
    const acme = identity.createOrg('Acme').id;
    const globex = identity.createOrg('Globex').id;
    const [adminA, devA, viewerA, adminB, devB] = [
      key(acme, 'admin'),
      key(acme, 'developer'),
      key(acme, 'viewer'),
      key(globex, 'admin'),
      key(globex, 'developer'),
    ];
    const forwarded: string[] = [];
    const server = new UasApiServer({
      runtime,
      identity,
      apiKey: 'boot-key',
      tenants: new TenantRegistry({ storage, root: join(root, 'tenants'), audit }),
      forwardModel: async (m: TenantModel) => (forwarded.push(m.name), { choices: [{ message: { content: 'hi' } }] }),
    });
    const base = server.baseUrl(await server.listen());
    const call = (method: string, p: string, k: string, body?: unknown) =>
      fetch(`${base}${p}`, {
        method,
        headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    try {
      const created = await call('POST', `/api/v1/admin/tenants/${acme}/models`, adminA, { name: 'llama', vramMb: 1 });
      expect(created.status).toBe(201);
      const { model } = (await created.json()) as { model: TenantModel };

      expect((await call('POST', `/api/v1/admin/tenants/${acme}/models`, adminB, { name: 'x' })).status).toBe(404);
      expect((await call('GET', `/api/v1/admin/tenants/${acme}`, adminB)).status).toBe(404);
      const listB = (await (await call('GET', '/api/v1/tenant/models', devB)).json()) as { models: unknown[] };
      expect(listB.models).toEqual([]);
      expect((await call('POST', `/api/v1/tenant/models/${model.id}/chat`, devB, {})).status).toBe(404);
      expect((await call('POST', `/api/v1/tenant/models/${model.id}/chat`, viewerA, {})).status).toBe(403);
      const ok = await call('POST', `/api/v1/tenant/models/${model.id}/chat`, devA, { messages: [] });
      expect(ok.status).toBe(200);
      expect(forwarded).toEqual(['llama']);
      const usage = (await (await call('GET', `/api/v1/admin/tenants/${acme}`, adminA)).json()) as {
        usage: { loaded: string[] };
      };
      expect(usage.usage.loaded).toEqual([model.id]);
      expect(audit.all.some((e) => e.action === 'tenant.model.access' && e.outcome === 'denied')).toBe(true);

      // Own model server per org: only the operator may set it (an org admin could aim it at internal hosts).
      const own = { name: 'qwen', endpoint: 'http://127.0.0.1:11435/v1/' };
      expect((await call('POST', `/api/v1/admin/tenants/${acme}/models`, adminA, own)).status).toBe(403);
      const set = await call('POST', `/api/v1/admin/tenants/${globex}/models`, 'boot-key', own);
      expect(set.status).toBe(201);
      expect(((await set.json()) as { model: TenantModel }).model).toMatchObject({
        tenant: globex,
        endpoint: 'http://127.0.0.1:11435/v1',
      });
      const bad = { name: 'x', endpoint: 'file:///etc/passwd' };
      expect((await call('POST', `/api/v1/admin/tenants/${globex}/models`, 'boot-key', bad)).status).toBe(400);
    } finally {
      await server.close();
      runtime.close();
    }
  });
});

describe('IF-014 per-tenant model server', () => {
  it('sends a model with its own endpoint there, not to the shared server', async () => {
    const seen: string[] = [];
    const engine = createServer((rq, rs) => {
      seen.push(rq.url ?? '');
      rs.setHeader('content-type', 'application/json');
      rs.end(JSON.stringify({ choices: [{ message: { content: 'gpu1' } }] }));
    });
    await new Promise<void>((r) => engine.listen(0, '127.0.0.1', r));
    const port = (engine.address() as { port: number }).port;
    try {
      const forward = openAiForwarder(() => undefined); // no shared server
      const model = { name: 'qwen', endpoint: `http://127.0.0.1:${port}/v1` } as TenantModel;
      expect(await forward(model, { messages: [] })).toMatchObject({ choices: [{ message: { content: 'gpu1' } }] });
      expect(seen).toEqual(['/v1/chat/completions']);
      await expect(forward({ name: 'x' } as TenantModel, {})).rejects.toThrow(/No model server/);
    } finally {
      engine.close();
    }
  });
});

describe('IF-014 real model size from the engine', () => {
  it('replaces a too-small declared size with the Ollama reading; over the cap = refused + unloaded', async () => {
    const unloads: unknown[] = [];
    const ollama = createServer((rq, rs) => {
      let raw = '';
      rq.on('data', (d) => (raw += d));
      rq.on('end', () => {
        rs.setHeader('content-type', 'application/json');
        if (rq.url === '/api/ps') {
          const size = 3000 * 1_048_576;
          const held = unloads.length > 0 ? [] : [{ name: 'big:latest', model: 'big:latest', size, size_vram: size }];
          rs.end(JSON.stringify({ models: held }));
          return;
        }
        if (rq.url === '/api/generate') unloads.push(JSON.parse(raw));
        rs.end(JSON.stringify({ choices: [{ message: { content: 'hi' } }] }));
      });
    });
    await new Promise<void>((r) => ollama.listen(0, '127.0.0.1', r));
    const v1 = `http://127.0.0.1:${(ollama.address() as { port: number }).port}/v1`;
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const reg = new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root: join(root, 'tenants'),
      audit,
      meter: engineMeter(() => v1),
    });
    reg.setLimits('acme', { vramMb: 1000 }, 'op');
    const m = reg.registerModel('acme', { name: 'big', vramMb: 100, memoryMb: 0 }, 'admin'); // under-declared
    const forward = openAiForwarder(() => v1);
    try {
      await reg.run('acme', m.id, (x) => forward(x, { messages: [] })); // the loading call itself completes
      expect(reg.model('acme', m.id).vramMb).toBe(3000);
      expect(unloads).toEqual([{ model: 'big', keep_alive: 0 }]);
      await expect(reg.run('acme', m.id, (x) => forward(x, { messages: [] }))).rejects.toThrow(
        /VRAM limit: 3000 > 1000/
      );
      expect(audit.query({ action: 'tenant.model.measure' })[0]).toMatchObject({
        context: { declared: { vramMb: 100 }, measured: { vramMb: 3000, memoryMb: 0 } },
      });
    } finally {
      ollama.close();
    }
  });
});

describe('IF-014 / CC-012 org-scoped admin + cost report', () => {
  it('keeps org admins inside their org; the bootstrap key sees all; costs are per user and team', async () => {
    const storage = createStorage({ backend: 'memory' });
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('ok')] }),
      cwd: root,
      storage,
      audit,
      killSwitch: new KillSwitch({ dir: join(root, 'home') }),
    });
    const identity = new IdentityStore({ storage, audit });
    const acme = identity.createOrg('Acme').id;
    const globex = identity.createOrg('Globex').id;
    const adminA = identity.createUser({ name: 'ann', role: 'admin', orgId: acme });
    const devA = identity.createUser({ name: 'dan', role: 'developer', orgId: acme });
    const devB = identity.createUser({ name: 'bob', role: 'developer', orgId: globex });
    const team = identity.createTeam(acme, 'core');
    identity.setTeamMember(team.id, devA.id, true);
    const kA = identity.createApiKey(adminA.id).key;
    const kB = identity.createApiKey(identity.createUser({ name: 'gus', role: 'admin', orgId: globex }).id).key;
    const server = new UasApiServer({ runtime, identity, apiKey: 'boot-key' });
    const base = server.baseUrl(await server.listen());
    const call = async (k: string, method: string, p: string, body?: unknown) => {
      const r = await fetch(`${base}${p}`, {
        method,
        headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return { status: r.status, json: (await r.json()) as Record<string, unknown> };
    };
    try {
      const names = (r: { json: Record<string, unknown> }) =>
        (r.json['users'] as { name: string }[]).map((u) => u.name);
      expect(names(await call(kA, 'GET', '/api/v1/admin/users')).sort()).toEqual(['ann', 'dan']);
      expect(names(await call('boot-key', 'GET', '/api/v1/admin/users'))).toHaveLength(4);
      expect((await call(kA, 'POST', '/api/v1/admin/apikeys', { userId: devB.id })).status).toBe(404);
      expect((await call(kA, 'POST', `/api/v1/admin/users/${devB.id}`, { role: 'admin' })).status).toBe(404);
      expect((await call(kA, 'POST', `/api/v1/admin/teams/${team.id}/members`, { userId: devB.id })).status).toBe(404);
      expect((await call(kA, 'POST', '/api/v1/admin/users', { name: 'x', orgId: globex })).status).toBe(404);
      expect((await call(kA, 'POST', '/api/v1/admin/orgs', { name: 'New' })).status).toBe(403);
      expect((await call(kB, 'GET', '/api/v1/admin/teams')).json['teams']).toEqual([]);

      await runtime.runTask({ task: 'hi', actor: devA.id });
      const costs = await call(kA, 'GET', '/api/v1/admin/costs');
      expect(costs.json['users']).toEqual([expect.objectContaining({ actor: devA.id, name: 'dan', calls: 1 })]);
      expect(costs.json['teams']).toEqual([expect.objectContaining({ name: 'core', calls: 1 })]);
      expect((await call(kB, 'GET', '/api/v1/admin/costs')).json['users']).toEqual([]);
      const auditB = (await call(kB, 'GET', '/api/v1/admin/audit')).json['entries'] as { actor?: string }[];
      expect(auditB.every((e) => e.actor !== devA.id && e.actor !== adminA.id)).toBe(true);
      expect(JSON.stringify((await call(kB, 'GET', '/api/v1/admin/report')).json)).not.toContain(devA.id);

      // Server-wide controls: with two orgs, only the server operator may change them.
      expect((await call(kA, 'POST', '/api/v1/admin/killswitch', { reason: 'x' })).status).toBe(403);
      expect((await call(kA, 'POST', '/api/v1/admin/org-policy', {})).status).toBe(403);
      expect((await call(kA, 'POST', '/api/v1/admin/retention', {})).status).toBe(403);
      expect((await call(kA, 'GET', '/api/v1/admin/killswitch')).status).toBe(200);
      expect((await call('boot-key', 'POST', '/api/v1/admin/killswitch', { reason: 'x' })).json['engaged']).toBe(true);
      expect((await call('boot-key', 'POST', '/api/v1/admin/killswitch', { engaged: false })).status).toBe(200);
    } finally {
      await server.close();
      runtime.close();
    }
  });
});
