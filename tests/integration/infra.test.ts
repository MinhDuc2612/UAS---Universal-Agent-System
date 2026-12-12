/**
 * UAS — Phase 5 infrastructure: workers (IF-005), environments (IF-006),
 * migrations + ops templates (IF-007), signed offline updates (IF-012).
 */
import Database from 'better-sqlite3';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runWorker, WorkerPool } from '../../src/infrastructure/distributed/index.js';
import {
  captureEnvironment,
  diffEnvironment,
  restoreEnvironment,
  snapshotEnvironment,
} from '../../src/infrastructure/environment/index.js';
import { TEMPLATES, writeTemplate } from '../../src/infrastructure/ops.js';
import {
  applyUpdate,
  buildUpdate,
  findUpdates,
  packUpdate,
  rollbackUpdate,
  UpdateError,
} from '../../src/infrastructure/updates.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage, migrate } from '../../src/runtime/storage/index.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { IdentityStore } from '../../src/security/identity.js';
import { generateSigningKeys } from '../../src/security/signature.js';
import { mockProvider, textResponse } from '../unit/runtime/mock-provider.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-infra-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('IF-005 worker pool', () => {
  it('balances by capacity and labels, then requeues the tasks of a lost worker', () => {
    let now = 0;
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const pool = new WorkerPool({ audit, heartbeatTtlMs: 1000, maxAttempts: 2, now: () => now });
    const a = pool.register('a', 'alice', 1);
    const gpu = pool.register('gpu', 'alice', 2, ['gpu']);
    const t1 = pool.submit('one', 'alice');
    const t2 = pool.submit('two', 'alice', { labels: ['gpu'] });
    const t3 = pool.submit('three', 'alice');

    expect(pool.next(a.id)?.id).toBe(t1.id);
    expect(pool.next(a.id)).toBeUndefined(); // full
    expect(pool.next(gpu.id)?.id).toBe(t2.id); // only gpu fits the label
    expect(pool.next(gpu.id)?.id).toBe(t3.id);
    pool.complete(gpu.id, t2.id, { ok: true, output: 'ok' });
    expect(pool.task(t2.id)?.status).toBe('done');

    // Worker "a" goes silent; gpu keeps beating.
    now = 900;
    expect(pool.heartbeat(gpu.id)).toBe(true);
    now = 1500;
    expect(pool.reap()).toBe(1);
    expect(pool.worker(gpu.id)?.status).toBe('active');
    expect(pool.worker(a.id)?.status).toBe('lost');
    expect(pool.heartbeat(a.id)).toBe(false);
    expect(pool.task(t1.id)?.status).toBe('queued');
    expect(() => pool.complete(a.id, t1.id, { ok: true, output: '' })).toThrow();

    // Second loss hits maxAttempts: the task fails instead of looping.
    const b = pool.register('b', 'alice');
    expect(pool.next(b.id)?.id).toBe(t1.id);
    now = 3000;
    pool.reap();
    expect(pool.task(t1.id)?.status).toBe('failed');
    expect(audit.all.map((e) => e.action)).toContain('task.requeue');
  });

  it('keeps the queue across a restart: running tasks go back to the queue, old finished ones are dropped', () => {
    const storage = createStorage({ backend: 'memory' });
    let now = Date.parse('2026-12-01T00:00:00Z');
    const clock = () => now;
    const a = new WorkerPool({ storage, now: clock });
    const w = a.register('w', 'alice', 2);
    const done = a.submit('old', 'alice');
    a.next(w.id);
    a.complete(w.id, done.id, { ok: true, output: '' });
    const running = a.submit('running', 'alice');
    a.next(w.id);
    const queued = a.submit('queued', 'alice');

    now += 60_000;
    const b = new WorkerPool({ storage, now: clock }); // server restart
    expect(b.task(running.id)).toMatchObject({ status: 'queued' });
    expect(b.task(running.id)?.workerId).toBeUndefined();
    expect(b.task(queued.id)?.status).toBe('queued');
    expect(b.task(done.id)?.status).toBe('done');
    const w2 = b.register('w', 'alice', 2);
    expect(b.next(w2.id)?.id).toBe(running.id); // order kept

    now += 8 * 86_400_000;
    const c = new WorkerPool({ storage, now: clock });
    expect(c.task(done.id)).toBeUndefined();
    expect(storage.get(`worker/task/${done.id}`)).toBeUndefined();
  });

  it('runs a task end to end over HTTP; a worker acts only for its owner', async () => {
    const storage = createStorage({ backend: 'memory' });
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('42')] }),
      cwd: root,
      storage,
      audit,
    });
    const identity = new IdentityStore({ storage, audit });
    const org = identity.createOrg('Acme');
    const dev = identity.createApiKey(identity.createUser({ name: 'd', role: 'developer', orgId: org.id }).id).key;
    const other = identity.createApiKey(identity.createUser({ name: 'o', role: 'developer', orgId: org.id }).id).key;
    const viewer = identity.createApiKey(identity.createUser({ name: 'v', role: 'viewer', orgId: org.id }).id).key;
    const server = new UasApiServer({ runtime, identity });
    const base = server.baseUrl(await server.listen());
    const post = (p: string, body: unknown, k = dev) =>
      fetch(`${base}${p}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${k}`, 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
    const stop = new AbortController();
    try {
      expect((await post('/api/v1/workers/tasks', { task: 'x' }, viewer)).status).toBe(403);
      const { task } = (await (await post('/api/v1/workers/tasks', { task: 'answer?' })).json()) as {
        task: { id: string };
      };
      const loop = runWorker({ url: base, token: dev, runtime, name: 'w1', pollMs: 10, signal: stop.signal });
      for (let i = 0; i < 200 && server.workers.task(task.id)?.status !== 'done'; i++) {
        await new Promise((r) => setTimeout(r, 10));
      }
      stop.abort();
      await loop;
      expect(server.workers.task(task.id)?.result).toMatchObject({ ok: true, output: '42' });
      const w = server.workers.stats().workers[0]!;
      expect((await post(`/api/v1/workers/${w.id}/heartbeat`, {}, other)).status).toBe(404);
      expect((await post(`/api/v1/workers/${w.id}/heartbeat`, {})).status).toBe(200);
    } finally {
      stop.abort();
      await server.close();
      runtime.close();
    }
  });
});

describe('IF-006 environments', () => {
  it('snapshots, detects drift, and restores with a frozen install', async () => {
    const pkg = (v: string) => JSON.stringify({ name: 'p', dependencies: { zod: v } });
    writeFileSync(join(root, 'package.json'), pkg('4.0.0'));
    writeFileSync(join(root, 'package-lock.json'), '{"lockfileVersion":3}');
    const snap = snapshotEnvironment(root, 'base');
    expect(snap.packageManager).toBe('npm');
    expect(snap.dependencies).toEqual({ zod: '4.0.0' });
    expect(diffEnvironment(snap, captureEnvironment(root))).toEqual([]);

    writeFileSync(join(root, 'package.json'), pkg('5.0.0'));
    expect(diffEnvironment(snap, captureEnvironment(root))).toContain('zod 5.0.0, want 4.0.0');

    const ran: string[] = [];
    const r = await restoreEnvironment(root, 'base', async (c) => {
      ran.push(c);
      return { ok: true, output: '' };
    });
    expect(ran).toEqual(['npm ci']);
    expect(r).toMatchObject({ ok: true, drift: [] });
    expect(() => snapshotEnvironment(root, '../x')).toThrow();
  });
});

describe('IF-007 migrations + templates', () => {
  it('applies pending migrations once and refuses a newer schema', () => {
    const db = new Database(':memory:');
    expect(migrate(db)).toBe(1);
    expect(db.pragma('user_version', { simple: true })).toBe(1);
    let calls = 0;
    const steps = [() => undefined, () => void calls++];
    migrate(db, steps);
    migrate(db, steps);
    expect(calls).toBe(1);
    db.pragma('user_version = 9');
    expect(() => migrate(db)).toThrow(/newer/);
    db.close();
  });

  it('writes a CI template and never overwrites without force', () => {
    const p = writeTemplate(root, 'ci-github');
    expect(readFileSync(p, 'utf8')).toContain('uas license-scan');
    expect(() => writeTemplate(root, 'ci-github')).toThrow(/exists/);
    expect(writeTemplate(root, 'ci-github', true)).toBe(p);
  });

  // npm "uas" is someone else's package ("Universal App Store"), so a CI
  // template must never install it. UAS comes from its own repo at a commit
  // the user pins in the CI variable UAS_COMMIT; anything else stops the job.
  it('CI templates install UAS from its repo at a pinned commit, never npm "uas"', () => {
    for (const kind of ['ci-github', 'ci-gitlab'] as const) {
      const text = TEMPLATES[kind].content;
      expect(text).not.toMatch(/npm (install|i) (-g|--global) uas(\s|$)/m);
      expect(text).toContain('https://github.com/MinhDuc2612/UAS---Universal-Agent-System.git "$UAS_COMMIT"');
      expect(text).toContain('FETCH_HEAD');
      const guard = text
        .split('\n')
        .find((l) => l.includes('grep -Eqx'))
        ?.replace(/^\s*(- )?/, '');
      expect(guard, kind).toBeDefined();
      const run = (commit: string | undefined): number =>
        spawnSync('sh', ['-c', guard ?? 'exit 9'], {
          env: { PATH: process.env.PATH, ...(commit === undefined ? {} : { UAS_COMMIT: commit }) },
        }).status ?? -1;
      expect(run(undefined)).toBe(1);
      expect(run('v0.1.0')).toBe(1);
      expect(run('main')).toBe(1);
      expect(run('d2a8b14')).toBe(1); // short SHA: not pinned enough
      expect(run('d2a8b14aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa')).toBe(0);
    }
    // GitHub: the variable reaches the shell through env, never pasted into the script.
    expect(TEMPLATES['ci-github'].content).toContain('UAS_COMMIT: ${{ vars.UAS_COMMIT }}');
    expect(TEMPLATES['ci-github'].content).not.toMatch(/run:.*\$\{\{ vars\.UAS_COMMIT/);
  });
});

describe('IF-012 signed offline updates', () => {
  const keys = generateSigningKeys();
  const setup = () => {
    const install = join(root, 'install');
    const release = join(root, 'release');
    mkdirSync(join(release, 'dist'), { recursive: true });
    mkdirSync(install);
    writeFileSync(join(install, 'package.json'), JSON.stringify({ name: 'uas', version: '0.1.0' }));
    writeFileSync(join(install, 'old.js'), 'old');
    writeFileSync(join(release, 'old.js'), 'new');
    writeFileSync(join(release, 'dist', 'added.js'), 'added');
    return { install, bundle: buildUpdate(release, '0.2.0', keys.privateKey) };
  };

  it('verifies, applies, and rolls back on demand', async () => {
    const { install, bundle } = setup();
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const r = await applyUpdate(bundle, { installDir: install, publicKey: keys.publicKey, audit });
    expect(r).toMatchObject({ applied: true, from: '0.1.0', to: '0.2.0', files: 2 });
    expect(readFileSync(join(install, 'old.js'), 'utf8')).toBe('new');
    expect(readFileSync(join(install, 'dist', 'added.js'), 'utf8')).toBe('added');
    expect(audit.all.map((e) => e.action)).toEqual(['update.verify', 'update.apply']);

    expect((await applyUpdate(bundle, { installDir: install, publicKey: keys.publicKey })).applied).toBe(false);
    expect(rollbackUpdate(install, audit)).toBe('0.1.0');
    expect(readFileSync(join(install, 'old.js'), 'utf8')).toBe('old');
    expect(existsSync(join(install, 'dist', 'added.js'))).toBe(false);
  });

  it('blocks tampered, wrongly signed, unkeyed, and unsafe updates', async () => {
    const { install, bundle } = setup();
    const o = { installDir: install, publicKey: keys.publicKey };
    const tampered = { ...bundle, files: { ...bundle.files, 'old.js': Buffer.from('evil').toString('base64') } };
    await expect(applyUpdate(tampered, o)).rejects.toThrow(/checksum/);
    await expect(applyUpdate(bundle, { ...o, publicKey: generateSigningKeys().publicKey })).rejects.toThrow(
      /signature/
    );
    await expect(applyUpdate(bundle, { ...o, publicKey: undefined })).rejects.toThrow(UpdateError);
    const escaped = packUpdate('0.3.0', { '../escape.js': 'eA==' }, keys.privateKey);
    await expect(applyUpdate(escaped, o)).rejects.toThrow(/unsafe path/);
    expect(existsSync(join(root, 'escape.js'))).toBe(false);
    expect(readFileSync(join(install, 'old.js'), 'utf8')).toBe('old');
  });

  it('rolls back when the health check fails', async () => {
    const { install, bundle } = setup();
    const audit = new AuditLog({ dir: join(root, 'audit') });
    await expect(
      applyUpdate(bundle, { installDir: install, publicKey: keys.publicKey, audit, healthCheck: () => false })
    ).rejects.toThrow(/rolled back/);
    expect(readFileSync(join(install, 'old.js'), 'utf8')).toBe('old');
    expect(existsSync(join(install, 'dist', 'added.js'))).toBe(false);
    expect(existsSync(join(install, '.uas-version'))).toBe(false);
    expect(audit.all.map((e) => e.action)).toContain('update.rollback');
  });

  it('finds the newest update file on removable media', () => {
    const { bundle } = setup();
    const usb = join(root, 'usb');
    mkdirSync(usb);
    writeFileSync(join(usb, 'a.uasupdate'), JSON.stringify({ ...bundle, version: '0.1.5' }));
    writeFileSync(join(usb, 'b.uasupdate'), JSON.stringify(bundle));
    writeFileSync(join(usb, 'junk.uasupdate'), 'not json');
    expect(findUpdates(usb).map((u) => u.version)).toEqual(['0.2.0', '0.1.5']);
  });
});
