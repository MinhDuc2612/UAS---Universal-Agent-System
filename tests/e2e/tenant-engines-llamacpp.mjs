/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs Docker and a folder with one small .gguf model.
// Run from the repo root (model: https://huggingface.co/ggml-org/models, tinyllamas/stories15M-q4_0.gguf):
//   npm run compile
//   docker run --rm -v uas-e2e-node:/usr/local node:22 true      # puts Node in a volume
//   docker run --rm -v uas-e2e-node:/opt/node -v "$PWD":/w:ro -v /path/to/models:/models:ro -w /w \
//     --entrypoint /opt/node/bin/node ghcr.io/ggml-org/llama.cpp:server tests/e2e/tenant-engines-llamacpp.mjs
//   docker volume rm uas-e2e-node
// IF-014 on engines that are not Ollama:
//  - one `llama-server` per org has no unload call: UAS stops it to free memory, and starts it again on the next call;
//  - a `llama-server` router (many models) has one: UAS uses it, and the size counts until the model is gone.
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, readdirSync } from 'node:fs';
import { engineMeter, openAiForwarder, TenantRegistry } from '../../dist/src/infrastructure/tenancy.js';
import { TenantEngines } from '../../dist/src/infrastructure/tenant-engines.js';

const LLAMA = '/app/llama-server';
process.env.LD_LIBRARY_PATH = '/app'; // this image keeps its libraries there; UAS passes the path on
const ROUTER = 'http://127.0.0.1:11602';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let fails = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) fails++;
};
const mem = new Map();
const storage = {
  get: (k) => (mem.has(k) ? JSON.parse(mem.get(k)) : undefined),
  set: (k, v) => void mem.set(k, JSON.stringify(v)),
  delete: (k) => mem.delete(k),
  keys: (p) => [...mem.keys()].filter((k) => p === undefined || k.startsWith(p)),
};
const gguf = readdirSync('/models').find((f) => f.endsWith('.gguf'));
mkdirSync('/tmp/many', { recursive: true });
for (const name of ['one', 'two']) copyFileSync(`/models/${gguf}`, `/tmp/many/${name}.gguf`);

const engines = new TenantEngines(
  [{ orgId: 'acme', gpus: [], port: 11601, command: LLAMA, args: ['-m', `/models/${gguf}`, '--port', '11601'] }],
  { log: (l) => console.log('[engine]', l) }
);
const router = spawn(LLAMA, ['--models-dir', '/tmp/many', '--port', '11602'], { stdio: 'ignore' });
const meter = engineMeter(
  () => `${ROUTER}/v1`,
  (port) => (port === 11602 ? router.pid : engines.pid(port))
);
const reg = new TenantRegistry({ storage, root: '/tmp/t', audit: { record: () => {} }, meter, engines });
const forward = openAiForwarder(() => `${ROUTER}/v1`);
const say = { messages: [{ role: 'user', content: 'Once upon a time' }], max_tokens: 5 };
const ask = (org, id) =>
  reg
    .run(org, id, async (m) => typeof (await forward(m, say)).choices[0].message.content)
    .catch((err) => `refused: ${err.message}`);
/** Models that the router holds in memory. */
const held = async () =>
  (await (await fetch(`${ROUTER}/models`)).json()).data.filter((m) => m.status.value === 'loaded').map((m) => m.id);
/** Room for one model of this size, not for two. */
const capAt = (org, memoryMb) => reg.setLimits(org, { vramMb: 1, memoryMb: Math.round(memoryMb * 1.5) }, 'op');

try {
  engines.start();
  for (const end = Date.now() + 60_000; Date.now() < end; await sleep(200)) {
    if (await held().catch(() => undefined)) break;
  }
  for (const org of ['acme', 'globex']) reg.setLimits(org, { vramMb: 1, memoryMb: 100_000 }, 'op');

  // The org's own engine.
  const own = reg.registerModel('acme', { name: 'own', vramMb: 0, memoryMb: 1 }, 'admin').id;
  let reply = await ask('acme', own);
  check(reply === 'string', `acme's chat is answered by its own llama-server (${reply})`);
  const ownMb = reg.model('acme', own).memoryMb;
  check(ownMb > 20, `real size from the process: ${ownMb} MB RAM (declared 1)`);
  const first = engines.pid(11601);
  const onRouter = { name: 'one', vramMb: 0, memoryMb: ownMb, endpoint: `${ROUTER}/v1`, sizeKnown: true };
  const other = reg.registerModel('acme', onRouter, 'op').id;
  capAt('acme', ownMb);
  reply = await ask('acme', other);
  check(reply === 'string', `another model of acme needs the room and answers (${reply})`);
  check(engines.pid(11601) === undefined, 'llama-server cannot unload, so UAS stopped it');
  check(reg.usage('acme').loaded.join() === other, 'only the other model counts now');
  check((await held()).join() === 'one', 'the router holds it');
  reply = await ask('acme', own);
  check(reply === 'string', `the next call starts acme's engine again (${reply})`);
  check(engines.pid(11601) !== undefined && engines.pid(11601) !== first, 'it is a new process');
  check((await held()).length === 0, 'the other model has really left the router');

  // The shared router: an org admin declares 1 MB; two models, room for one.
  const a = reg.registerModel('globex', { name: 'one', vramMb: 0, memoryMb: 1 }, 'admin').id;
  reply = await ask('globex', a);
  check(reply === 'string', `globex's first model answers on the router (${reply})`);
  const { memoryMb } = reg.model('globex', a);
  check(memoryMb > 20, `real size: ${memoryMb} MB RAM (declared 1)`);
  capAt('globex', memoryMb);
  const b = reg.registerModel('globex', { name: 'two', vramMb: 0, memoryMb }, 'admin').id;
  reply = await ask('globex', b);
  check(reply === 'string', `the second model answers (${reply})`);
  check((await held()).join() === 'two', `the router holds only the second one (${await held()})`);
  check(reg.usage('globex').loaded.join() === b, 'and only the second one counts');
} catch (err) {
  check(false, `no error: ${err?.stack ?? err}`);
} finally {
  router.kill();
  await engines.close();
}
console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
