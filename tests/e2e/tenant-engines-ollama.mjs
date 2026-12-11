/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs Docker. Run from the repo root:
//   npm run compile
//   docker run --rm -v uas-e2e-node:/usr/local node:22 true      # puts Node in a volume
//   docker run --rm -v uas-e2e-node:/opt/node -v "$PWD":/w:ro -w /w --entrypoint /opt/node/bin/node \
//     ollama/ollama tests/e2e/tenant-engines-ollama.mjs smollm2:135m
//   docker volume rm uas-e2e-node
// With NVIDIA GPUs: add `--gpus all` and pass two GPU UUIDs (`nvidia-smi -L`) after the model name.
// UAS starts two real `ollama serve` processes, one per org:
//  - IF-014: GPU pin, own model folder, routing, real sizes, restart after a crash, clean stop;
//  - LMH-006: OllamaEngine load and unload change what Ollama really holds.
import { execFileSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { listeningPid, processMemory } from '../../dist/src/infrastructure/resource-cost/hardware.js';
import { engineMeter, openAiForwarder, TenantRegistry } from '../../dist/src/infrastructure/tenancy.js';
import { TenantEngines } from '../../dist/src/infrastructure/tenant-engines.js';
import { OllamaEngine } from '../../dist/src/intelligence/model-hub/ollama-engine.js';

const [model = 'smollm2:135m', gpuA = 'GPU-test-a', gpuB = 'GPU-test-b'] = process.argv.slice(2);
const MB = 1_048_576;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) fails++;
};
async function until(what, fn, ms = 60_000) {
  for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) {
    const v = await Promise.resolve()
      .then(fn)
      .catch(() => undefined);
    if (v) return v;
  }
  throw new Error(`timeout: ${what}`);
}
const mem = new Map();
const storage = {
  get: (k) => (mem.has(k) ? JSON.parse(mem.get(k)) : undefined),
  set: (k, v) => void mem.set(k, JSON.stringify(v)),
  delete: (k) => mem.delete(k),
  keys: (p) => [...mem.keys()].filter((k) => p === undefined || k.startsWith(p)),
};
const events = [];
const audit = { record: (e) => events.push(e) };
/** Command lines of every running Ollama process (zombies have none). */
const ollamaProcesses = () =>
  readdirSync('/proc')
    .filter((p) => /^\d+$/.test(p))
    .map((p) => {
      try {
        return readFileSync(`/proc/${p}/cmdline`, 'utf8').split('\0').join(' ').trim();
      } catch {
        return '';
      }
    })
    .filter((c) => /ollama|llama-server/.test(c) && !c.includes('tenant-engines-ollama.mjs'));

process.env.UAS_API_KEY = 'server-secret';
const engines = new TenantEngines(
  [
    { orgId: 'acme', gpus: [gpuA], port: 11501, modelsDir: '/tmp/models/acme' },
    { orgId: 'globex', gpus: [gpuB], port: 11502, modelsDir: '/tmp/models/globex' },
  ],
  { audit, log: (l) => console.log('[engine]', l), retryMs: 200 }
);
const up = (port) => until(`engine ${port}`, async () => (await fetch(`http://127.0.0.1:${port}/api/version`)).ok);
try {
  engines.start();
  await Promise.all([up(11501), up(11502)]);
  const env = readFileSync(`/proc/${engines.pid(11501)}/environ`, 'utf8').split('\0');
  check(env.includes(`CUDA_VISIBLE_DEVICES=${gpuA}`), `acme's engine is pinned to ${gpuA}`);
  check(!env.some((v) => v.includes('server-secret')), "the server's key is not in the engine's environment");

  execFileSync('ollama', ['pull', model], { env: { ...process.env, OLLAMA_HOST: '127.0.0.1:11501' }, stdio: 'ignore' });
  const acme = new OllamaEngine({ baseUrl: 'http://127.0.0.1:11501' });
  const globex = new OllamaEngine({ baseUrl: 'http://127.0.0.1:11502' });
  check(
    (await acme.list()).some((m) => m.id === model),
    `acme has ${model}`
  );
  check((await globex.list()).length === 0, "globex's engine does not see acme's model files");

  // LMH-006: load and unload against the real API.
  await acme.load(model);
  check(
    (await acme.status()).some((m) => m.id === model),
    'OllamaEngine.load: Ollama holds the model'
  );
  const used = await processMemory(engines.pid(11501));
  const alone = await processMemory(engines.pid(11502));
  check(
    used.ramBytes + used.vramBytes > alone.ramBytes + alone.vramBytes + 100 * MB,
    `process reading: acme ${Math.round(used.ramBytes / MB)} MB RAM + ${Math.round(used.vramBytes / MB)} MB VRAM, idle globex ${Math.round(alone.ramBytes / MB)} + ${Math.round(alone.vramBytes / MB)}`
  );
  const found = await listeningPid(11501);
  if (found === undefined) console.log('SKIP port lookup: this image has no `ss`');
  else check(found === engines.pid(11501), `port lookup finds the engine (pid ${found})`);
  await acme.unload(model);
  await until('unload', async () => (await acme.status()).length === 0, 15_000).catch(() => undefined);
  check((await acme.status()).length === 0, 'OllamaEngine.unload: Ollama freed the model');

  // IF-014: routing + real size, through the registry.
  const meter = engineMeter(
    () => undefined,
    (port) => engines.pid(port)
  );
  const reg = new TenantRegistry({ storage, root: '/tmp/t', audit, meter, engineFor: (o) => engines.endpoint(o) });
  const forward = openAiForwarder(() => undefined); // there is no shared engine: only the own one can answer
  const id = reg.registerModel('acme', { name: model, vramMb: 1, memoryMb: 1 }, 'op').id;
  const ask = () =>
    reg.run('acme', id, (m) => forward(m, { messages: [{ role: 'user', content: 'Say hi' }], max_tokens: 5 }));
  const reply = await ask();
  check(typeof reply?.choices?.[0]?.message?.content === 'string', "acme's chat is answered by acme's engine");
  const real = reg.model('acme', id);
  check(
    real.vramMb + real.memoryMb > 50,
    `real size: ${real.vramMb} MB VRAM + ${real.memoryMb} MB RAM (declared 1 + 1)`
  );

  // Crash and recovery.
  const old = engines.pid(11501);
  process.kill(old, 'SIGKILL');
  await until('restart', () => engines.pid(11501) !== undefined && engines.pid(11501) !== old);
  await up(11501);
  check(
    typeof (await ask())?.choices?.[0]?.message?.content === 'string',
    'after a crash the engine is back and answers'
  );
  check(events.filter((e) => e.action === 'tenant.engine.exit').length === 1, 'the crash is in the audit log');
} catch (err) {
  check(false, `no error: ${err?.stack ?? err}`);
} finally {
  await engines.close();
  await sleep(500);
  const left = ollamaProcesses();
  check(left.length === 0, `stop leaves no engine or model process (${JSON.stringify(left)})`);
}
console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
