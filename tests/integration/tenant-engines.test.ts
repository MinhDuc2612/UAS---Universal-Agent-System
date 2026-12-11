/**
 * UAS — One engine per org on its own GPU, real memory readings for any engine,
 * and room-making inside a tenant's cap (IF-014). The engine here is a small
 * real process that starts a child, as Ollama does with its model runners.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { listeningPid, processMemory } from '../../src/infrastructure/resource-cost/hardware.js';
import { engineMeter, TenantRegistry, type ModelMeter } from '../../src/infrastructure/tenancy.js';
import { TenantEngines } from '../../src/infrastructure/tenant-engines.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { IdentityStore } from '../../src/security/identity.js';
import { mockProvider } from '../unit/runtime/mock-provider.js';

const MB = 1_048_576;
let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-engines-'));
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

const freePort = (): Promise<number> =>
  new Promise((done) => {
    const s = createServer().listen(0, '127.0.0.1', () => {
      const { port } = s.address() as { port: number };
      s.close(() => done(port));
    });
  });
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Not Ollama (no /api/ps). Answers with its GPU pin; saves its env and its child's pid. */
const FAKE_ENGINE = `
const { spawn } = require('node:child_process');
const { writeFileSync } = require('node:fs');
const port = Number(process.env.OLLAMA_HOST.split(':')[1]);
const runner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });
writeFileSync(process.argv[2] + '/' + port + '.json', JSON.stringify({ env: process.env, runner: runner.pid }));
require('node:http').createServer((q, s) => {
  if (q.url !== '/v1/chat/completions') return s.writeHead(404).end();
  s.setHeader('content-type', 'application/json');
  s.end(JSON.stringify({ choices: [{ message: { content: process.env.CUDA_VISIBLE_DEVICES } }] }));
}).listen(port, '127.0.0.1');
`;

describe('IF-014 one engine per org, pinned to its GPU', () => {
  it('starts, pins, routes, measures, restarts, and stops the engines', async () => {
    vi.stubEnv('UAS_API_KEY', 'server-secret');
    const script = join(root, 'engine.cjs');
    writeFileSync(script, FAKE_ENGINE);
    const storage = createStorage({ backend: 'memory' });
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const runtime = createRuntime({ provider: mockProvider({ responses: [] }), cwd: root, storage, audit });
    const identity = new IdentityStore({ storage, audit });
    const [acme, globex] = [identity.createOrg('Acme').id, identity.createOrg('Globex').id];
    const key = (orgId: string): string =>
      identity.createApiKey(identity.createUser({ name: 'dev', role: 'developer', orgId }).id).key;
    const keys = { [acme]: key(acme), [globex]: key(globex) };
    const ports = { [acme]: await freePort(), [globex]: await freePort() };
    const engine = (orgId: string, gpu: string) => ({
      orgId,
      gpus: [gpu],
      port: ports[orgId]!,
      command: process.execPath,
      args: [script, root],
      modelsDir: join(root, orgId),
      env: { HF_HOME: '/srv/hf', CUDA_VISIBLE_DEVICES: 'all' }, // the pin wins
    });
    const engines = new TenantEngines([engine(acme, 'GPU-aaa'), engine(globex, 'GPU-bbb')], { audit, retryMs: 20 });
    const server = new UasApiServer({ runtime, identity, apiKey: 'boot-key', engines });
    const base = server.baseUrl(await server.listen());
    const chat = async (org: string, model: string): Promise<{ status: number; text: string }> => {
      const res = await fetch(`${base}/api/v1/tenant/models/${model}/chat`, {
        method: 'POST',
        headers: { authorization: `Bearer ${keys[org]}`, 'content-type': 'application/json' },
        body: JSON.stringify({ messages: [] }),
      });
      return { status: res.status, text: await res.text() };
    };
    const saved = (org: string): { env: Record<string, string>; runner: number } =>
      JSON.parse(readFileSync(join(root, `${ports[org]}.json`), 'utf8')) as never;
    try {
      const a = server.tenants.registerModel(acme, { name: 'm', vramMb: 1, memoryMb: 1 }, 'op').id;
      const b = server.tenants.registerModel(globex, { name: 'm', vramMb: 1, memoryMb: 1 }, 'op').id;
      expect((await chat(acme, a)).status).toBe(503); // not started yet: a clear error, not a crash
      engines.start();
      await vi.waitFor(async () => expect((await chat(acme, a)).text).toContain('GPU-aaa'), 10_000);
      await vi.waitFor(async () => expect((await chat(globex, b)).text).toContain('GPU-bbb'), 10_000);

      expect(saved(acme).env).toMatchObject({
        CUDA_VISIBLE_DEVICES: 'GPU-aaa',
        CUDA_DEVICE_ORDER: 'PCI_BUS_ID',
        OLLAMA_HOST: `127.0.0.1:${ports[acme]}`,
        OLLAMA_MODELS: join(root, acme),
        HF_HOME: '/srv/hf',
      });
      expect(saved(acme).env['UAS_API_KEY']).toBeUndefined();

      // Real size of a non-Ollama engine: the RAM of its two real processes, not the declared 1 MB.
      expect(server.tenants.model(acme, a).memoryMb).toBeGreaterThan(20);
      expect(server.tenants.model(acme, a).endpoint).toBeUndefined(); // the engine's address is not saved in the model

      // A crash: the old runner is cleaned up and a new engine serves the org.
      const before = { engine: engines.pid(ports[acme]!)!, runner: saved(acme).runner };
      process.kill(before.engine, 'SIGKILL');
      await vi.waitFor(() => expect(alive(before.runner)).toBe(false), 5000);
      await vi.waitFor(async () => expect((await chat(acme, a)).text).toContain('GPU-aaa'), 10_000);
      expect(engines.pid(ports[acme]!)).not.toBe(before.engine);
      expect(audit.query({ action: 'tenant.engine.exit' })).toHaveLength(1);

      const left = [acme, globex].flatMap((o) => [engines.pid(ports[o]!)!, saved(o).runner]);
      expect(left.every(alive)).toBe(true);
      await engines.close();
      await vi.waitFor(() => expect(left.filter(alive)).toEqual([]), 5000);
    } finally {
      await engines.close();
      await server.close();
      runtime.close();
    }
  }, 40_000);

  it('a missing engine program is reported and tried again, and does not stop the server', async () => {
    const lines: string[] = [];
    const engines = new TenantEngines([{ orgId: 'acme', gpus: [], port: 1, command: 'uas-no-such-engine' }], {
      log: (l) => lines.push(l),
      retryMs: 5,
    });
    engines.start();
    await vi.waitFor(() => expect(lines.length).toBeGreaterThan(1));
    expect(lines[0]).toMatch(/acme:1 stopped .*ENOENT/);
    await engines.close();
  });

  it('config refuses two orgs on one GPU, port, or org, and mixed GPU names', () => {
    const parse = (...engines: unknown[]) => UasConfigSchema.safeParse({ server: { engines } });
    const a = { orgId: 'a', gpus: ['GPU-1'], port: 11435 };
    expect(parse(a, { orgId: 'b', gpus: ['GPU-2'], port: 11436 }).success).toBe(true);
    for (const bad of [
      { orgId: 'b', gpus: ['GPU-1'], port: 11436 },
      { orgId: 'b', gpus: ['GPU-2'], port: 11435 },
      { orgId: 'a', gpus: ['GPU-2'], port: 11436 },
      { orgId: 'b', gpus: ['0'], port: 11436 },
      { orgId: 'b', gpus: ['all'], port: 11436 },
    ]) {
      expect(parse(a, bad).success).toBe(false);
    }
  });
});

describe('IF-014 real memory of any engine', () => {
  it('adds up RAM and VRAM over the whole process tree, and nothing else', async () => {
    const tools: Record<string, string> = {
      // pid ppid pgid rss(KiB): engine 100, runner 101, its worker 102 (own group), orphan 103 (group of 100), other 200
      ps: '  102   101  102  4096\n  100     1  100  1024\n  101   100  100  2048\n  103     1  100  1024\n  200     1  200 99999\n',
      'nvidia-smi': '102, 5000\n102, 3000\n200, 9000\n101, [N/A]\n',
    };
    const run = async (cmd: string): Promise<string | undefined> => tools[cmd];
    expect(await processMemory(100, run)).toEqual({ ramBytes: 8 * MB, vramBytes: 8000 * MB });
    expect(await processMemory(999, run)).toBeUndefined();
    delete tools['nvidia-smi']; // no NVIDIA GPU: RAM only
    expect(await processMemory(100, run)).toEqual({ ramBytes: 8 * MB, vramBytes: 0 });
    expect((await processMemory(process.pid))!.ramBytes).toBeGreaterThan(10 * MB); // the real `ps`
  });

  it('finds the process that listens on a port', async () => {
    const ss = 'LISTEN 0 4096 127.0.0.1:8000 0.0.0.0:* users:(("vllm",pid=4242,fd=7))\n';
    expect(await listeningPid(8000, async () => ss, 'linux')).toBe(4242);
    expect(await listeningPid(8000, async () => '4242\n4300\n', 'darwin')).toBe(4242);
    expect(await listeningPid(8000, async () => '', 'linux')).toBeUndefined();
    expect(await listeningPid(8000, async () => undefined, 'darwin')).toBeUndefined();
  });

  it('charges a tenant only for its own models on an engine', async () => {
    let vramMb = 0;
    const meter = engineMeter(
      () => 'http://127.0.0.1:1/v1', // nothing listens: not Ollama
      () => 42,
      {
        processMemory: async () => ({ ramBytes: 0, vramBytes: vramMb * MB }),
        listeningPid: async () => undefined,
      }
    );
    const reg = new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root,
      defaults: { vramMb: 50_000, memoryMb: 50_000, storageMb: 1, maxConcurrent: 4 },
      meter,
    });
    const add = (tenant: string, name: string) =>
      reg.registerModel(tenant, { name, vramMb: 1000, memoryMb: 0 }, 'admin').id;
    const run = (tenant: string, id: string) => reg.run(tenant, id, async () => 'ok');

    const a1 = add('acme', 'a1');
    vramMb = 6000;
    await run('acme', a1);
    expect(reg.model('acme', a1).vramMb).toBe(6000);
    const a2 = add('acme', 'a2');
    vramMb = 9000; // both models: a2 is the rest
    await run('acme', a2);
    expect(reg.model('acme', a2).vramMb).toBe(3000);
    const b1 = add('globex', 'b1');
    vramMb = 30_000; // globex shares the engine: nobody can say whose memory this is
    await run('globex', b1);
    expect(reg.model('globex', b1).vramMb).toBe(1000);
    // An engine on another machine cannot be read.
    expect(await meter.measure({ ...reg.model('acme', a1), endpoint: 'http://192.0.2.1:8000/v1' })).toBeUndefined();
  }, 20_000);
});

describe('IF-014 a tenant can switch models inside its cap', () => {
  it('frees its own idle models (least recently used first), never a busy one', async () => {
    const unloaded: string[] = [];
    const meter: ModelMeter = { measure: async () => undefined, unload: async (m) => void unloaded.push(m.name) };
    const reg = new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root,
      defaults: { vramMb: 10_000, memoryMb: 10_000, storageMb: 1, maxConcurrent: 4 },
      meter,
    });
    const add = (name: string, vramMb: number) => reg.registerModel('acme', { name, vramMb, memoryMb: 0 }, 'admin').id;
    const [a, b, c, huge] = [add('a', 5000), add('b', 5000), add('c', 5000), add('huge', 20_000)];
    const run = (id: string) => reg.run('acme', id, async () => 'ok');
    await run(a);
    await run(b);
    await run(a); // b is now the least recently used
    await run(c);
    expect(unloaded).toEqual(['b']);
    expect(reg.usage('acme').loaded).toEqual([a, c]);

    await expect(run(huge)).rejects.toThrow(/VRAM limit/); // can never fit: nothing is freed for it
    expect(reg.usage('acme').loaded).toEqual([a, c]);

    let release!: () => void;
    const busy = reg.run('acme', a, () => new Promise<void>((r) => (release = r)));
    await run(b); // a is busy, so c goes
    expect(unloaded).toEqual(['b', 'c']);
    release();
    await busy;
  });
});
