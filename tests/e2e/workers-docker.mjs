/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs Docker. Run from the repo root:
//   npm run compile && docker build -t uas-phase5-test . && node tests/e2e/workers-docker.mjs "$PWD"
// The container reaches this machine at host.docker.internal.
// Worker on a second machine: server + 1 worker on the Mac, 1 worker in a Docker
// container (separate Linux VM, own network). Container worker must finish tasks
// over the network; then it is killed mid-task and the Mac worker takes over.
import { spawn, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

const repo = process.argv[2];
const cli = join(repo, 'dist/src/control/cli/main.js');
const KEY = 'boot-e2e-key';
const CONTAINER = 'uas-e2e-w2';
const home = mkdtempSync(join(tmpdir(), 'uas-e2e-home-'));
const project = mkdtempSync(join(tmpdir(), 'uas-e2e-proj-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);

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
function start(name, cmd, args, extraEnv = {}) {
  const p = spawn(cmd, args, { cwd: project, env: { ...env, ...extraEnv }, stdio: ['ignore', 'pipe', 'pipe'] });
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
const task = async (id) => (await api('GET', `/api/v1/workers/tasks/${id}`)).json.task;
let failed = false;
const check = (ok, what) => {
  log(ok ? 'PASS' : 'FAIL', what);
  if (!ok) failed = true;
};

spawnSync('docker', ['rm', '-f', CONTAINER]);
try {
  start('server', process.execPath, [cli, 'serve', '--server', '--port', String(port)]);
  for (
    let i = 0;
    i < 100 &&
    !(await fetch(base + '/health').then(
      (r) => r.ok,
      () => false
    ));
    i++
  )
    await sleep(100);

  // Worker 2: a Linux container. It reaches the Mac at host.docker.internal.
  const cfg = JSON.stringify({
    providers: { ollama: { baseUrl: `http://host.docker.internal:${modelPort}` } },
    defaultModel: 'fake',
  });
  start(
    'docker-w2',
    'docker',
    [
      'run',
      '--rm',
      '--name',
      CONTAINER,
      '-e',
      'UAS_API_KEY',
      '-e',
      'CFG',
      '-e',
      'SERVER',
      '--entrypoint',
      'sh',
      'uas-phase5-test',
      '-c',
      'mkdir -p "$UAS_HOME_DIR" && printf %s "$CFG" > "$UAS_HOME_DIR/config.json" && uname -sm && exec node /app/dist/src/control/cli/main.js worker --server "$SERVER" --name w-docker',
    ],
    { CFG: cfg, SERVER: `http://host.docker.internal:${port}`, DOCKER_CONFIG: join(homedir(), '.docker') }
  );
  let workers = [];
  for (let i = 0; i < 300; i++) {
    workers = (await api('GET', '/api/v1/workers')).json.workers ?? [];
    if (workers.some((w) => w.name === 'w-docker')) break;
    await sleep(200);
  }
  const dockerW = workers.find((w) => w.name === 'w-docker');
  check(dockerW !== undefined, 'container worker registered with the Mac server over the network');
  if (!dockerW) throw new Error('container worker never registered');

  // Phase 1: only the container worker runs; it must finish a task.
  const first = (await api('POST', '/api/v1/workers/tasks', { task: 'first', model: 'fake' })).json.task.id;
  for (let i = 0; i < 40 && (await task(first))?.status !== 'done'; i++) await sleep(500);
  const t1 = await task(first);
  check(
    t1?.status === 'done' && t1.result?.ok && t1.workerId === dockerW.id,
    `container worker finished a task (status ${t1?.status}, by ${t1?.workerId === dockerW.id ? 'container' : t1?.workerId})`
  );

  // Phase 2: add a Mac worker, give the container a task, kill the container mid-task.
  start('mac-w1', process.execPath, [cli, 'worker', '--server', base, '--name', 'w-mac']);
  await sleep(1500);
  const ids = [];
  for (let i = 0; i < 4; i++)
    ids.push((await api('POST', '/api/v1/workers/tasks', { task: `t${i}`, model: 'fake' })).json.task.id);
  let victim;
  for (let i = 0; i < 40 && !victim; i++) {
    const w = ((await api('GET', '/api/v1/workers')).json.workers ?? []).find((x) => x.id === dockerW.id);
    victim = w?.running?.[0];
    if (!victim) await sleep(250);
  }
  check(victim !== undefined, `container worker is running a task (${victim})`);
  spawnSync('docker', ['kill', CONTAINER]);
  log('killed the container (docker kill)');
  for (let i = 0; i < 70; i++) {
    const s = await Promise.all(ids.map(task));
    if (s.every((t) => t?.status === 'done')) break;
    await sleep(1000);
  }
  const final = await Promise.all(ids.map(task));
  const v = await task(victim);
  check(
    final.every((t) => t?.status === 'done' && t.result?.ok),
    `all tasks done: ${final.map((t) => t?.status).join(',')}`
  );
  check(
    v?.attempts >= 2 && v.workerId !== dockerW.id,
    `failover: the killed container's task finished on the Mac (attempts ${v?.attempts})`
  );
  const stats = (await api('GET', '/api/v1/workers')).json.workers.find((x) => x.id === dockerW.id);
  check(stats?.status === 'lost', `container worker marked lost (${stats?.status})`);
} catch (err) {
  failed = true;
  log('ERROR', err);
} finally {
  spawnSync('docker', ['rm', '-f', CONTAINER]);
  for (const p of procs) p.kill('SIGKILL');
  model.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
  log(failed ? 'RESULT: FAIL' : 'RESULT: PASS');
  process.exit(failed ? 1 : 0);
}
