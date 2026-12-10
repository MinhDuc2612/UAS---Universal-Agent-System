/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Run from the repo root:
//   npm run compile && node tests/e2e/workers-restart.mjs "$PWD"
// Takes ~2 min (waits past the 30 s worker heartbeat TTL). Uses a temp HOME, not ~/.uas.
// Real multi-process check: 1 server, 2 `uas worker` processes, a fake Ollama.
// Kills worker A mid-task (failover), then restarts the server (queue persistence).
import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = process.argv[2];
const cli = join(repo, 'dist/src/control/cli/main.js');
const KEY = 'boot-e2e-key';
const home = mkdtempSync(join(tmpdir(), 'uas-e2e-home-'));
const project = mkdtempSync(join(tmpdir(), 'uas-e2e-proj-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

// Fake Ollama: /api/chat answers "done" after 4 s.
const model = createServer(async (req, res) => {
  let body = '';
  for await (const c of req) body += c;
  if (req.url === '/api/tags') return res.end(JSON.stringify({ models: [{ name: 'fake' }] }));
  const stream = JSON.parse(body || '{}').stream === true;
  await sleep(4000);
  const last = {
    model: 'fake',
    message: { role: 'assistant', content: stream ? '' : 'done' },
    done: true,
    done_reason: 'stop',
    prompt_eval_count: 1,
    eval_count: 1,
  };
  if (!stream) return res.end(JSON.stringify(last));
  res.write(JSON.stringify({ model: 'fake', message: { role: 'assistant', content: 'done' }, done: false }) + '\n');
  res.end(JSON.stringify(last) + '\n');
});
await new Promise((r) => model.listen(0, '127.0.0.1', r));
const modelPort = model.address().port;

mkdirSync(join(home, '.uas'), { recursive: true });
writeFileSync(
  join(home, '.uas', 'config.json'),
  JSON.stringify({ providers: { ollama: { baseUrl: `http://127.0.0.1:${modelPort}` } }, defaultModel: 'fake' })
);

const port = 18000 + Math.floor(Math.random() * 1000);
const base = `http://127.0.0.1:${port}`;
const env = { PATH: process.env.PATH, HOME: home, UAS_API_KEY: KEY };
const procs = new Set();
function start(name, args) {
  const p = spawn(process.execPath, [cli, ...args], { cwd: project, env, stdio: ['ignore', 'pipe', 'pipe'] });
  procs.add(p);
  const out = (d) =>
    String(d)
      .trim()
      .split('\n')
      .forEach((l) => l && log(`[${name}]`, l.replace(/#token=\S+/, '#token=***')));
  p.stdout.on('data', out);
  p.stderr.on('data', out);
  p.on('exit', () => procs.delete(p));
  return p;
}
const api = async (method, path, body) => {
  const r = await fetch(base + path, {
    method,
    headers: { authorization: `Bearer ${KEY}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: r.status, json: await r.json().catch(() => ({})) };
};
async function waitUp() {
  for (let i = 0; i < 100; i++) {
    try {
      if ((await fetch(base + '/health')).ok) return;
    } catch {}
    await sleep(100);
  }
  throw new Error('server did not start');
}
const exited = (p) => new Promise((r) => (p.exitCode !== null ? r() : p.once('exit', r)));

let failed = false;
const check = (ok, what) => {
  log(ok ? 'PASS' : 'FAIL', what);
  if (!ok) failed = true;
};

try {
  let server = start('server', ['serve', '--server', '--port', String(port)]);
  await waitUp();
  start('wA', ['worker', '--server', base, '--name', 'wA']);
  const wB = start('wB', ['worker', '--server', base, '--name', 'wB']);
  await sleep(1500);

  const ids = [];
  for (let i = 0; i < 5; i++)
    ids.push((await api('POST', '/api/v1/workers/tasks', { task: `task ${i}`, model: 'fake' })).json.task.id);
  await sleep(1500);

  // 1) Kill worker A while it runs a task.
  const stats = (await api('GET', '/api/v1/workers')).json;
  const a = stats.workers.find((w) => w.name === 'wA');
  const victimTask = a.running[0];
  check(victimTask !== undefined, `worker A is running a task (${victimTask})`);
  const wA = [...procs].find((p) => p.spawnargs.includes('wA'));
  wA.kill('SIGKILL');
  log('killed worker A (SIGKILL)');

  // Wait past the 30 s heartbeat TTL: A's task must go back to the queue and finish on B.
  for (let i = 0; i < 60; i++) {
    const t = (await api('GET', `/api/v1/workers/tasks/${victimTask}`)).json.task;
    if (t?.status === 'done') break;
    await sleep(1000);
  }
  const victim = (await api('GET', `/api/v1/workers/tasks/${victimTask}`)).json.task;
  check(
    victim?.status === 'done' && victim.attempts >= 2,
    `failover: A's task finished on B (status ${victim?.status}, attempts ${victim?.attempts})`
  );

  // 2) Restart the server with tasks still in the queue.
  for (let i = 5; i < 8; i++)
    ids.push((await api('POST', '/api/v1/workers/tasks', { task: `task ${i}`, model: 'fake' })).json.task.id);
  await sleep(1000); // B takes one: it is running during the restart
  const before = await Promise.all(
    ids.map(async (id) => (await api('GET', `/api/v1/workers/tasks/${id}`)).json.task.status)
  );
  log('before restart:', before.join(','));
  check(
    before.some((s) => s !== 'done'),
    'some tasks are still open before the restart'
  );
  server.kill('SIGTERM');
  await exited(server);
  log('server stopped');
  server = start('server', ['serve', '--server', '--port', String(port)]);
  await waitUp();
  const after = await Promise.all(
    ids.map(async (id) => (await api('GET', `/api/v1/workers/tasks/${id}`)).json.task?.status)
  );
  log('after restart:', after.join(','));
  check(
    after.every((s) => s !== undefined),
    `all ${ids.length} tasks are still known after the restart`
  );

  for (let i = 0; i < 60; i++) {
    const s = await Promise.all(
      ids.map(async (id) => (await api('GET', `/api/v1/workers/tasks/${id}`)).json.task?.status)
    );
    if (s.every((x) => x === 'done')) break;
    await sleep(1000);
  }
  const final = await Promise.all(ids.map(async (id) => (await api('GET', `/api/v1/workers/tasks/${id}`)).json.task));
  check(
    final.every((t) => t?.status === 'done' && t.result?.ok === true),
    `all tasks done: ${final.map((t) => t?.status).join(',')}`
  );
  const w = (await api('GET', '/api/v1/workers')).json.workers;
  check(
    w.some((x) => x.name === 'wB' && x.status === 'active'),
    'worker B registered again after the restart'
  );
  const requeue = (await api('GET', '/api/v1/admin/audit?action=task.requeue')).json.entries ?? [];
  check(requeue.length >= 1, `audit has task.requeue (${requeue.length})`);
  wB.kill('SIGTERM');
  await exited(wB);
} catch (err) {
  failed = true;
  log('ERROR', err);
} finally {
  for (const p of procs) p.kill('SIGKILL');
  model.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
  process.exit(failed ? 1 : 0);
}
