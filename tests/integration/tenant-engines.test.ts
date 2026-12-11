/**
 * UAS — One engine per org on its own GPU, real memory readings for any engine,
 * and room-making inside a tenant's cap (IF-014). The engine here is a small
 * real process that starts a child, as Ollama does with its model runners.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import {
  cardFor,
  containerMemory,
  gpuCards,
  listeningPid,
  processes,
  processMemory,
  type GpuProcess,
} from '../../src/infrastructure/resource-cost/hardware.js';
import { engineMeter, TenantRegistry, type ModelMeter, type TenantModel } from '../../src/infrastructure/tenancy.js';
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

/** A machine with two NVIDIA cards; `apps` says which process uses which. */
const twoCards = (apps: GpuProcess[] = []) => ({
  gpuCards: async () => [
    { index: '0', uuid: 'GPU-aaa', migs: [] },
    { index: '1', uuid: 'GPU-bbb', migs: [] },
  ],
  gpuProcesses: async () => apps,
  seesHostPids: () => true,
});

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
    const engines = new TenantEngines([engine(acme, 'GPU-aaa'), engine(globex, 'GPU-bbb')], {
      audit,
      retryMs: 20,
      hardware: twoCards(),
    });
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
    expect(lines[0]).toMatch(/acme:1 stopped: exit code 127.*uas-no-such-engine/);
    await expect(engines.ready('acme')).rejects.toThrow(/is down/);
    await engines.close();
  });

  it('says so when it runs in a container that cannot check the GPUs', async () => {
    const lines: string[] = [];
    const engines = new TenantEngines([{ orgId: 'acme', gpus: ['GPU-aaa'], port: await freePort(), command: 'true' }], {
      log: (l) => lines.push(l),
      hardware: { ...twoCards(), seesHostPids: () => false },
    });
    engines.start();
    expect(lines.join()).toContain('--pid=host');
    await engines.close();
  });

  it('a killed server takes its engines and their model processes with it', async () => {
    // The real source in a real second process: `kill -9` gives it no chance to clean up.
    const files = ['infrastructure/tenant-engines', 'infrastructure/resource-cost/hardware', 'security/sandbox'];
    for (const f of files) {
      const out = join(root, 'src', `${f}.js`);
      mkdirSync(dirname(out), { recursive: true });
      const options = { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 };
      const source = readFileSync(join(process.cwd(), 'src', `${f}.ts`), 'utf8');
      writeFileSync(out, ts.transpileModule(source, { compilerOptions: options }).outputText);
    }
    writeFileSync(join(root, 'package.json'), '{"type":"module"}');
    writeFileSync(join(root, 'engine.cjs'), FAKE_ENGINE);
    const port = await freePort();
    const config = { orgId: 'acme', gpus: [], port, command: process.execPath, args: [join(root, 'engine.cjs'), root] };
    writeFileSync(
      join(root, 'server.js'),
      `import { TenantEngines } from './src/infrastructure/tenant-engines.js';
       const engines = new TenantEngines([${JSON.stringify(config)}]);
       engines.start();
       setInterval(() => {}, 1000);
       await engines.ready('acme');
       console.log(engines.pid(${port}));`
    );
    const server = spawn(process.execPath, [join(root, 'server.js')], { stdio: ['ignore', 'pipe', 'inherit'] });
    const engine = Number(await new Promise<string>((r) => server.stdout.once('data', (d: Buffer) => r(d.toString()))));
    const { runner } = JSON.parse(readFileSync(join(root, `${port}.json`), 'utf8')) as { runner: number };
    try {
      expect([engine, runner].every(alive)).toBe(true);
      server.kill('SIGKILL');
      await vi.waitFor(() => expect([engine, runner].filter(alive)).toEqual([]), 5000);
    } finally {
      for (const pid of [engine, runner].filter(alive)) process.kill(pid, 'SIGKILL');
    }
  }, 20_000);

  it('never answers from another program that holds the port, and starts when the port is free', async () => {
    const script = join(root, 'engine.cjs');
    writeFileSync(script, FAKE_ENGINE);
    const port = await freePort();
    const squatter = createHttpServer((_q, r) => r.end('{}'));
    await new Promise<void>((r) => squatter.listen(port, '127.0.0.1', r));
    const lines: string[] = [];
    const engines = new TenantEngines(
      [{ orgId: 'acme', gpus: [], port, command: process.execPath, args: [script, root] }],
      { log: (l) => lines.push(l), retryMs: 20 }
    );
    try {
      engines.start();
      await vi.waitFor(() => expect(lines[0]).toContain(`another program uses port ${port}`));
      await expect(engines.ready('acme')).rejects.toThrow(/is down/);
      expect(existsSync(join(root, `${port}.json`))).toBe(false);
      await new Promise((r) => squatter.close(r));
      await vi.waitFor(() => engines.ready('acme'), 10_000);
    } finally {
      squatter.close();
      await engines.close();
    }
  }, 20_000);

  it('stops an engine that cannot unload when its org needs the room, and starts it again on the next call', async () => {
    const script = join(root, 'engine.cjs');
    writeFileSync(script, FAKE_ENGINE);
    const other = createHttpServer((_q, r) => r.writeHead(404).end());
    await new Promise<void>((r) => other.listen(0, '127.0.0.1', r));
    const elsewhere = `http://127.0.0.1:${(other.address() as { port: number }).port}/v1`;
    const port = await freePort();
    const engines = new TenantEngines([
      { orgId: 'acme', gpus: [], port, command: process.execPath, args: [script, root] },
    ]);
    const reg = new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root,
      defaults: { vramMb: 1000, memoryMb: 100_000, storageMb: 1, maxConcurrent: 4 },
      meter: engineMeter(
        () => undefined,
        (p) => engines.pid(p)
      ),
      engines,
    });
    const add = (name: string, endpoint?: string) =>
      reg.registerModel(
        'acme',
        { name, vramMb: 800, memoryMb: 0, sizeKnown: true, ...(endpoint ? { endpoint } : {}) },
        'op'
      ).id;
    const [own, remote] = [add('own'), add('remote', elsewhere)];
    const ask = (id: string) =>
      reg.run('acme', id, async (m) => (await fetch(m.endpoint!, { method: 'POST' }), engines.pid(port)));
    try {
      engines.start();
      const first = await ask(own);
      expect(first).toBeGreaterThan(0);
      expect(await ask(remote)).toBeUndefined(); // the engine is stopped, so its memory is really free
      expect(alive(first!)).toBe(false);
      expect(reg.usage('acme').loaded).toEqual([remote]);

      // `remote` runs on an engine the server cannot stop and that cannot unload: it still counts, so no room.
      await expect(ask(own)).rejects.toThrow(/VRAM limit: 1600 > 1000/);
      expect(reg.usage('acme').loaded).toEqual([remote]);

      await new Promise((r) => other.close(r)); // that engine is gone now, and the model with it
      const again = await ask(own);
      expect(again).toBeGreaterThan(0);
      expect(again).not.toBe(first);
    } finally {
      other.close();
      await engines.close();
    }
  }, 30_000);

  it('checks the GPU pin: an unknown card does not start, a wrong card stops the engine, a foreign process is reported', async () => {
    const script = join(root, 'engine.cjs');
    writeFileSync(script, FAKE_ENGINE);
    const apps: GpuProcess[] = [];
    const lines: string[] = [];
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const engine = async (orgId: string, gpu: string) => ({
      orgId,
      gpus: [gpu],
      port: await freePort(),
      command: process.execPath,
      args: [script, root],
    });
    const a = await engine('acme', '0');
    const b = await engine('globex', 'GPU-bbb');
    const c = await engine('initech', 'GPU-zzz');
    const engines = new TenantEngines([a, b, c], {
      audit,
      log: (l) => lines.push(l),
      retryMs: 10_000,
      gpuCheckMs: 100,
      hardware: twoCards(apps),
    });
    const runner = (port: number) =>
      (JSON.parse(readFileSync(join(root, `${port}.json`), 'utf8')) as { runner: number }).runner;
    try {
      engines.start();
      await Promise.all([engines.ready('acme'), engines.ready('globex')]);
      await expect(engines.ready('initech')).rejects.toThrow(/is down/);
      expect(lines.join()).toContain('no such GPU: GPU-zzz');

      // Each model process is on its own card; this test's process sits on acme's card too.
      apps.push({ gpu: 'GPU-aaa', pid: runner(a.port) }, { gpu: 'GPU-bbb', pid: runner(b.port) });
      apps.push({ gpu: 'GPU-aaa', pid: process.pid });
      await vi.waitFor(() => expect(lines.join()).toContain(`process ${process.pid} uses it too`), 5000);
      expect(engines.pid(a.port)).toBeDefined();
      expect(engines.pid(b.port)).toBeDefined();

      // globex's model process shows up on acme's card.
      apps[1] = { gpu: 'GPU-aaa', pid: runner(b.port) };
      await vi.waitFor(() => expect(engines.pid(b.port)).toBeUndefined(), 5000);
      await expect(engines.ready('globex')).rejects.toThrow(/ran on GPU GPU-aaa, which is not its own/);
      await engines.stop('globex'); // a later "free the memory" must not bring it back
      await expect(engines.ready('globex')).rejects.toThrow(/not its own/);
      await engines.ready('acme');
      const outcomes = audit.query({ action: 'tenant.engine.gpu' }).map((e) => e.outcome);
      expect(outcomes).toEqual(expect.arrayContaining(['shared', 'denied']));
      expect(lines.filter((l) => l.includes(`process ${process.pid}`))).toHaveLength(1);
    } finally {
      await engines.close();
    }
  }, 30_000);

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
      { orgId: 'b', gpus: ['GPU-2'], port: 11436, command: '/usr/bin/docker' }, // the pin does not reach a container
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
      'nvidia-smi': 'GPU-a, 102, 5000\nGPU-b, 102, 3000\nGPU-a, 200, 9000\n',
    };
    const run = async (cmd: string): Promise<string | undefined> => tools[cmd];
    expect(await processMemory(100, run, true)).toEqual({ ramBytes: 8 * MB, vramBytes: 8000 * MB });
    expect(await processMemory(999, run, true)).toBeUndefined();

    // No number is better than one that leaves memory out.
    expect(await processMemory(100, run, false)).toBeUndefined(); // in a container: other process ids than nvidia-smi
    tools['nvidia-smi'] += 'GPU-a, 101, [N/A]\n';
    expect(await processMemory(100, run, true)).toBeUndefined();
    delete tools['nvidia-smi']; // no NVIDIA GPU: RAM only
    expect(await processMemory(100, run, false)).toEqual({ ramBytes: 8 * MB, vramBytes: 0 });
    tools['rocm-smi'] = 'GPU[0]: ...'; // an AMD card: its memory is not read
    expect(await processMemory(100, run, true)).toBeUndefined();
    expect((await processMemory(process.pid))!.ramBytes).toBeGreaterThan(10 * MB); // the real `ps`
  });

  it('counts what a Mac program holds for the GPU', async () => {
    const run = async (cmd: string): Promise<string> =>
      cmd === 'ps' ? ' 100 1 100 14336\n 101 1 101 2048\n' : 'PID    MEM\n100    605M+\n101    900K \n';
    expect((await processes(run, 'darwin')).map((r) => r.ramBytes)).toEqual([605 * MB, 2 * MB]);
    expect((await processes(run, 'linux')).map((r) => r.ramBytes)).toEqual([14 * MB, 2 * MB]);
  });

  it('reads the container that publishes a port', async () => {
    const run = async (cmd: string, args: readonly string[]): Promise<string | undefined> =>
      (<Record<string, string>>{
        'docker ps': 'abc123\n',
        'docker top': 'PID                 RSS\n4242                2048\n4300                1024\n',
        'nvidia-smi --query-compute-apps=gpu_uuid,pid,used_memory': 'GPU-a, 4300, 700\nGPU-a, 9, 5000\n',
      })[`${cmd} ${args[0]}`];
    expect(await containerMemory(8000, run)).toEqual({ ramBytes: 3 * MB, vramBytes: 700 * MB });
    expect(await containerMemory(8000, async () => '')).toBeUndefined();
    expect(await containerMemory(8000, async () => undefined)).toBeUndefined(); // no Docker
  });

  it('knows which card a pin names', async () => {
    // Layout from NVIDIA's nvidia-smi manual.
    const list = `GPU 0: NVIDIA H100 80GB HBM3 (UUID: GPU-c08d91cb-e324-655c-71ba-7570956445bc)
  MIG 1c.3g.40gb  Device  0: (UUID: MIG-c788539f-c1ea-5a36-8b4d-9b07d024b1bb)
  MIG 1g.10gb     Device  1: (UUID: MIG-b4b2228d-6933-5839-bc0e-41ab9edb61c6)
GPU 1: NVIDIA GeForce RTX 3090 (UUID: GPU-5d5ba0d6-d33d-2b2c-524d-9e3d8d2b8a77)
`;
    const cards = (await gpuCards(async () => list))!;
    const index = (pin: string): string | undefined => cardFor(pin, cards)?.index;
    expect(index('1')).toBe('1');
    expect(index('GPU-5d5ba0d6')).toBe('1');
    expect(index('MIG-b4b2228d-6933-5839-bc0e-41ab9edb61c6')).toBe('0');
    expect(index('MIG-GPU-c08d91cb-e324-655c-71ba-7570956445bc/1/0')).toBe('0');
    expect(index('2')).toBeUndefined();
    expect(await gpuCards(async () => undefined)).toBeUndefined();
  });

  it('finds the process that listens on a port', async () => {
    const ss = 'LISTEN 0 4096 127.0.0.1:8000 0.0.0.0:* users:(("vllm",pid=4242,fd=7))\n';
    expect(await listeningPid(8000, async () => ss, 'linux')).toBe(4242);
    expect(await listeningPid(8000, async () => 'p4242\ncllama-server\nf3\np4300\ncx\nf3\n', 'darwin')).toBe(4242);
    // These only pass the port on: their memory is not the engine's.
    expect(await listeningPid(8000, async () => ss.replace('vllm', 'docker-proxy'), 'linux')).toBeUndefined();
    expect(await listeningPid(8000, async () => 'p4242\ncssh\nf3\n', 'darwin')).toBeUndefined();
    expect(await listeningPid(8000, async () => '', 'linux')).toBeUndefined();
    expect(await listeningPid(8000, async () => undefined, 'darwin')).toBeUndefined();
  });

  it('charges each tenant for its own models on a shared engine', async () => {
    const engine = createHttpServer((_q, r) => r.writeHead(404).end()); // not Ollama
    await new Promise<void>((r) => engine.listen(0, '127.0.0.1', r));
    let vramMb: number | undefined = 0;
    const meter = engineMeter(
      () => `http://127.0.0.1:${(engine.address() as { port: number }).port}/v1`,
      () => 42,
      {
        processMemory: async () => (vramMb === undefined ? undefined : { ramBytes: 0, vramBytes: vramMb * MB }),
        listeningPid: async () => undefined,
        containerMemory: async () => undefined,
      }
    );
    const storage = createStorage({ backend: 'memory' });
    const registry = () =>
      new TenantRegistry({
        storage,
        root,
        defaults: { vramMb: 50_000, memoryMb: 50_000, storageMb: 1, maxConcurrent: 4 },
        meter,
      });
    let reg = registry();
    const add = (tenant: string, name: string) =>
      reg.registerModel(tenant, { name, vramMb: 1000, memoryMb: 0 }, 'admin').id;
    const run = (tenant: string, id: string) => reg.run(tenant, id, async () => 'ok');
    try {
      const a1 = add('acme', 'a1');
      vramMb = 6000;
      await run('acme', a1);
      expect(reg.model('acme', a1)).toMatchObject({ vramMb: 6000, sizeKnown: true });
      const a2 = add('acme', 'a2');
      vramMb = 9000; // both models: a2 is the rest
      await run('acme', a2);
      expect(reg.model('acme', a2).vramMb).toBe(3000);

      reg = registry(); // the server restarts; the engine still holds acme's models
      const b1 = add('globex', 'b1');
      vramMb = 30_000;
      await run('globex', b1);
      expect(reg.model('globex', b1).vramMb).toBe(21_000); // not 30 000: acme's sizes are known

      const same = add('initech', 'a1'); // the same model in the engine's memory as acme's a1
      await run('initech', same);
      expect(reg.model('initech', same).vramMb).toBe(6000);

      // Two unknown sizes at once: nobody could say whose memory it is, so the second waits.
      const [c1, d1] = [add('acme', 'c1'), add('globex', 'd1')];
      let release!: () => void;
      const first = reg.run('acme', c1, () => new Promise<void>((r) => (release = r)));
      await vi.waitFor(() => expect(release).toBeDefined());
      await expect(run('globex', d1)).rejects.toMatchObject({ status: 503 });
      vramMb = 31_500;
      release();
      await first;
      vramMb = 33_500;
      await run('globex', d1);
      expect(reg.model('acme', c1).vramMb).toBe(1500);
      expect(reg.model('globex', d1).vramMb).toBe(2000);

      // The engine cannot be read: an org admin's number does not count, the operator's does.
      vramMb = undefined;
      const claimed = add('umbrella', 'e1');
      await expect(run('umbrella', claimed)).rejects.toMatchObject({ status: 403 });
      expect(reg.usage('umbrella').loaded).toEqual([]);
      const declared = reg.registerModel('umbrella', { name: 'e1', vramMb: 1, memoryMb: 0, sizeKnown: true }, 'op').id;
      expect(await run('umbrella', declared)).toBe('ok');
    } finally {
      engine.close();
    }
  }, 20_000);

  it('does not read an engine on another machine', async () => {
    const meter = engineMeter(() => undefined);
    const far = { id: 'x', name: 'x', endpoint: 'http://192.0.2.1:8000/v1' } as TenantModel;
    vi.stubGlobal('fetch', async () => new Response('', { status: 404 }));
    try {
      expect(await meter.readable(far)).toBe('no');
      expect(await meter.measure(far)).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe('IF-014 a model leaves the count only when it left the engine', () => {
  /** A fake engine: `routes` gets "GET /path" or "POST /path" and the JSON body. */
  const serve = async (routes: (what: string, body: Record<string, unknown>) => unknown) => {
    const server = createHttpServer((q, r) => {
      let raw = '';
      q.on('data', (d) => (raw += d));
      q.on('end', () => {
        const reply = routes(`${q.method} ${q.url}`, raw === '' ? {} : (JSON.parse(raw) as Record<string, unknown>));
        r.writeHead(reply === undefined ? 404 : 200, { 'content-type': 'application/json' });
        r.end(JSON.stringify(reply ?? { error: 'not found' }));
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const meter = engineMeter(() => url);
    return {
      url,
      unload: (name: string) => meter.unload({ name } as TenantModel),
      misnamed: (name: string) => meter.misnamed({ name } as TenantModel),
      server,
    };
  };

  it('Ollama: waits until the model is gone, under any spelling of its name', async () => {
    let held = ['big:latest'];
    const { unload, server } = await serve((what, body) => {
      if (what === 'GET /api/ps') return { models: held.map((name) => ({ name, model: name })) };
      if (what !== 'POST /api/generate' || body['keep_alive'] !== 0) return undefined;
      setTimeout(() => (held = []), 300);
      return { done: true };
    });
    expect(await unload('registry.ollama.ai/library/BIG')).toBe(true);
    expect(held).toEqual([]);
    expect(await unload('other')).toBe(true); // was not loaded
    server.close();
  });

  it('LM Studio and a llama.cpp router: use their own unload call', async () => {
    const instances: Record<string, string[]> = { qwen: ['qwen', 'qwen:2'], gemma: ['gemma'] };
    const studio = await serve((what, body) => {
      if (what === 'POST /api/v1/models/unload') {
        for (const key of Object.keys(instances)) {
          instances[key] = instances[key]!.filter((i) => i !== body['instance_id']);
        }
        return { instance_id: body['instance_id'] };
      }
      if (what !== 'GET /api/v1/models') return undefined;
      const models = Object.entries(instances);
      return { models: models.map(([key, ids]) => ({ key, loaded_instances: ids.map((id) => ({ id })) })) };
    });
    expect(await studio.misnamed('qwen')).toBeUndefined();
    // Another spelling works for a chat, but says nothing about what is loaded.
    for (const name of ['Qwen', 'alibaba/qwen', 'alibaba/Qwen-GGUF/qwen-Q4_K_M.gguf', 'qwen:2']) {
      expect(await studio.misnamed(name)).toContain('as "qwen"');
      expect(await studio.unload(name)).toBe(false);
    }
    expect(await studio.misnamed('other')).toBe('The model\'s engine does not list a model "other"');
    expect(await studio.unload('qwen')).toBe(true);
    expect(instances).toEqual({ qwen: [], gemma: ['gemma'] });
    expect(await studio.unload('gemma')).toBe(true);
    expect(await studio.unload('Qwen')).toBe(true); // nothing is loaded at all
    // With a second download of one model, LM Studio adds the quantization to both names.
    delete instances['qwen'];
    Object.assign(instances, { 'qwen@q4_k_m': ['qwen'], 'qwen@q8_0': [] });
    expect(await studio.misnamed('qwen')).toContain('as "qwen@q4_k_m" or "qwen@q8_0"');
    expect(await studio.unload('qwen')).toBe(false);

    const reg = new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root,
      defaults: { vramMb: 9000, memoryMb: 9000, storageMb: 1, maxConcurrent: 4 },
      meter: engineMeter(() => studio.url),
    });
    const id = reg.registerModel('acme', { name: 'qwen', vramMb: 1, memoryMb: 1, sizeKnown: true }, 'op').id;
    await expect(reg.run('acme', id, async () => 'ok')).rejects.toMatchObject({ status: 400 });
    expect(reg.usage('acme').loaded).toEqual([]);
    studio.server.close();

    const status: Record<string, string> = { a: 'loaded', b: 'loaded' };
    const router = await serve((what, body) => {
      if (what === 'GET /models') {
        return { data: Object.entries(status).map(([id, value]) => ({ id, status: { value } })) };
      }
      if (what !== 'POST /models/unload') return undefined;
      status[String(body['model'])] = 'unloaded';
      return { success: true };
    });
    expect(await router.misnamed('a')).toBeUndefined();
    expect(await router.misnamed('A')).toContain('as "a"');
    expect(await router.unload('A')).toBe(false);
    expect(await router.unload('a')).toBe(true);
    expect(status).toEqual({ a: 'unloaded', b: 'loaded' });
    router.server.close();
  });

  it('an engine without an unload call: only "it does not hold this model" counts', async () => {
    const vllm = await serve((what) =>
      what === 'GET /v1/models' ? { data: [{ id: 'llama', owned_by: 'vllm' }] } : undefined
    );
    expect(await vllm.unload('llama')).toBe(false);
    expect(await vllm.unload('replaced-long-ago')).toBe(true);
    vllm.server.close();
    // llama-server with one model answers to any name, so its list proves nothing.
    const single = await serve((what) =>
      /^GET (\/v1)?\/models$/.test(what) ? { data: [{ id: 'm.gguf', owned_by: 'llamacpp' }] } : undefined
    );
    expect(await single.unload('any-name')).toBe(false);
    await new Promise((r) => single.server.close(r));
    expect(await single.unload('any-name')).toBe(true); // no engine, no model
  });
});

describe('IF-014 an engine that lets go of models by itself (LM Studio)', () => {
  it('a size has no part of a dropped model, nor of the program itself', async () => {
    const MB = 1_048_576;
    const sizes: Record<string, number> = { big: 5000, small: 700, third: 300 };
    let held: string[] = [];
    const server = createHttpServer((req, res) => {
      const models = Object.keys(sizes).map((key) => ({
        key,
        loaded_instances: held.filter((h) => h === key).map((id) => ({ id })),
      }));
      const known = req.url === '/api/v1/models';
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(known ? { models } : { error: 'Unexpected endpoint or method.' }));
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/v1`;
    const ram = (): number => 1000 + held.reduce((n, h) => n + sizes[h]!, 0); // 1000 MB without a model
    const reg = new TenantRegistry({
      storage: createStorage({ backend: 'memory' }),
      root,
      defaults: { vramMb: 9000, memoryMb: 9000, storageMb: 1, maxConcurrent: 4 },
      meter: engineMeter(() => url, undefined, {
        processMemory: async () => ({ ramBytes: ram() * MB, vramBytes: 0 }),
        listeningPid: async () => 1,
        containerMemory: async () => undefined,
      }),
    });
    const call = async (org: string, name: string, after: string[]): Promise<number> => {
      const { id } = reg.registerModel(org, { name, vramMb: 0, memoryMb: 1 }, 'a');
      await reg.run(org, id, async () => (held = after));
      return reg.model(org, id).memoryMb;
    };
    expect(await call('globex', 'big', ['big'])).toBe(5000);
    expect(await call('acme', 'small', ['small'])).toBe(700); // `big` was dropped to load it
    expect(await call('initech', 'third', ['small', 'third'])).toBe(300);
    expect(await call('umbrella', 'big', [])).toBe(1); // gone before the reading: the size stays unknown
    server.close();
  });
});

describe('IF-014 a tenant can switch models inside its cap', () => {
  it('frees its own idle models (least recently used first), never a busy one', async () => {
    const unloaded: string[] = [];
    let stuck: string | undefined;
    const meter: ModelMeter = {
      misnamed: async () => undefined,
      readable: async () => 'each',
      measure: async () => undefined,
      unload: async (m) => m.name !== stuck && unloaded.push(m.name) > 0,
    };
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

    // The engine does not let go of a: it still counts, and the next idle one goes.
    stuck = 'a';
    await run(c);
    expect(unloaded).toEqual(['b', 'c', 'b']);
    expect(reg.usage('acme').loaded).toEqual([a, c]);

    // A model that another org uses too stays in the engine when this org moves on.
    stuck = undefined;
    const both = reg.registerModel('globex', { name: 'c', vramMb: 5000, memoryMb: 0 }, 'admin').id;
    await reg.run('globex', both, async () => 'ok');
    await run(b); // a goes
    await run(a); // c leaves the count of acme, but not the engine
    expect(unloaded).toEqual(['b', 'c', 'b', 'a']);
    expect(reg.usage('acme').loaded).toEqual([b, a]);
  });
});
