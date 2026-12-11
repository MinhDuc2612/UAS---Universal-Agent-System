/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs Docker. Run from the repo root:
//   npm run compile
//   docker run -d --rm --name uas-e2e-ollama --network host ollama/ollama
//   docker exec uas-e2e-ollama ollama pull qwen2.5:0.5b
//   docker run --rm --network host -v "$PWD":/w -w /w node:22 node tests/e2e/tenancy-ollama.mjs qwen2.5:0.5b
//   docker stop uas-e2e-ollama
// (`--network host` keeps both containers on one network even where Docker does
// not forward ports to the host.)
// IF-014: a tenant declares a too-small model; after the first call the real size
// from Ollama /api/ps replaces it, the model is unloaded, and the next call is refused.
import { engineMeter, openAiForwarder, TenantRegistry } from '../../dist/src/infrastructure/tenancy.js';

const mem = new Map();
const storage = {
  name: 'map',
  init() {},
  close() {},
  get: (k) => (mem.has(k) ? JSON.parse(mem.get(k)) : undefined),
  set: (k, v) => void mem.set(k, JSON.stringify(v)),
  delete: (k) => mem.delete(k),
  keys: (p) => [...mem.keys()].filter((k) => p === undefined || k.startsWith(p)),
  clear: () => mem.clear(),
};
const events = [];
const audit = { record: (e) => events.push(e) };
const v1 = 'http://127.0.0.1:11434/v1';
const model = process.argv[2] ?? 'qwen2.5:0.5b';
const ps = async () => ((await (await fetch('http://127.0.0.1:11434/api/ps')).json()).models ?? []).map((m) => m.name);
let fails = 0;
const check = (ok, what) => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${what}`);
  if (!ok) fails++;
};

const reg = new TenantRegistry({ storage, root: '/tmp/tenants', audit, meter: engineMeter(() => v1) });
reg.setLimits('acme', { vramMb: 100_000, memoryMb: 100 }, 'op'); // CPU VM: the model lands in RAM
const m = reg.registerModel('acme', { name: model, vramMb: 0, memoryMb: 10 }, 'admin'); // declared too small
const fwd = openAiForwarder(() => v1);
const reply = await reg.run('acme', m.id, (x) =>
  fwd(x, { messages: [{ role: 'user', content: 'Say hi' }], max_tokens: 5 })
);
check(
  typeof reply?.choices?.[0]?.message?.content === 'string',
  `first call answered: ${JSON.stringify(reply?.choices?.[0]?.message?.content)}`
);
const real = reg.model('acme', m.id);
check(
  real.memoryMb + real.vramMb > 100,
  `real size recorded: vram ${real.vramMb} MB, memory ${real.memoryMb} MB (declared 0 / 10)`
);
check(
  events.some((e) => e.action === 'tenant.model.measure'),
  'tenant.model.measure audited'
);
await new Promise((r) => setTimeout(r, 1500));
const loaded = await ps();
check(!loaded.includes(model), `model unloaded from Ollama (loaded now: ${JSON.stringify(loaded)})`);
try {
  await reg.run('acme', m.id, (x) => fwd(x, { messages: [{ role: 'user', content: 'again' }], max_tokens: 5 }));
  check(false, 'second call refused');
} catch (err) {
  check(/memory limit/.test(String(err?.message)), `second call refused: ${err?.message}`);
}
console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
