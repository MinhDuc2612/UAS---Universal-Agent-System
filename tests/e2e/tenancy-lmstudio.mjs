/* eslint-disable no-console -- a manual check that reports to the terminal */
// Manual end-to-end check (not run by vitest). Needs LM Studio 0.4 or later (the headless `llmster` is enough,
// https://lmstudio.ai/docs/developer) on this machine, with two small models. Run from the repo root:
//   npm run compile
//   lms daemon up && lms server start --port 11701
//   lms ls                                                        # the exact model names
//   node tests/e2e/tenancy-lmstudio.mjs http://127.0.0.1:11701 <model-a> <model-b>
//   lms server stop && lms daemon down
// It loads and unloads these two models in LM Studio.
// IF-014 on a shared LM Studio: exact names only, real size, and a model leaves the count only when LM Studio let go.
import { engineMeter, openAiForwarder, TenantRegistry } from '../../dist/src/infrastructure/tenancy.js';

const [base, a, b] = process.argv.slice(2);
if (b === undefined) throw new Error('usage: tenancy-lmstudio.mjs <base url> <model-a> <model-b>');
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
const studio = async (path, body) => {
  const post = { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) };
  return (await fetch(`${base}/api/v1/models${path}`, body === undefined ? {} : post)).json();
};
/** What LM Studio itself says it holds. */
const held = async () => (await studio('')).models.flatMap((m) => m.loaded_instances.map((i) => i.id));
const wipe = async () => {
  for (const id of await held()) await studio('/unload', { instance_id: id });
};

const events = [];
const audit = { record: (e) => events.push(`${e.action}:${e.outcome}`) };
const reg = new TenantRegistry({ storage, root: '/tmp/t', audit, meter: engineMeter(() => `${base}/v1`) });
const forward = openAiForwarder(() => `${base}/v1`);
const body = { messages: [{ role: 'user', content: 'Say hi' }], max_tokens: 5 };
const limit = (org, mb) => reg.setLimits(org, { vramMb: mb, memoryMb: mb }, 'op');
const add = (org, name, mb = 1) => reg.registerModel(org, { name, vramMb: 0, memoryMb: mb }, 'admin').id;
let atStart = [];
const ask = (org, id) =>
  reg
    .run(org, id, async (m) => {
      atStart = await held();
      return typeof (await forward(m, body)).choices[0].message.content;
    })
    .catch((err) => `refused (${err.status}): ${err.message}`);

try {
  await wipe();
  for (const org of ['acme', 'globex', 'initech']) limit(org, 100_000);

  // LM Studio answers to this name too, but UAS could not tell later whether the model is still loaded.
  const other = await ask('acme', add('acme', a.toUpperCase()));
  check(other.startsWith('refused (400)') && other.includes(`"${a}"`), `another spelling: ${other}`);
  check((await held()).length === 0 && reg.usage('acme').loaded.length === 0, 'and nothing was loaded for it');

  const one = add('acme', a);
  let reply = await ask('acme', one);
  check(reply === 'string', `the first model answers (${reply})`);
  const size = reg.model('acme', one);
  check(size.vramMb + size.memoryMb > 50, `real size: ${size.vramMb} MB VRAM + ${size.memoryMb} MB RAM (declared 1)`);

  // A second copy of it, loaded by hand, must go too.
  await studio('/load', { model: a });
  check((await held()).length === 2, `LM Studio holds it twice (${await held()})`);
  limit('acme', Math.round(Math.max(size.vramMb, size.memoryMb) * 1.5)); // room for one model
  const two = add('acme', b, size.memoryMb);
  reply = await ask('acme', two);
  check(reply === 'string', `the second model needs the room and answers (${reply})`);
  check(atStart.length === 0, `LM Studio had let go of both copies before that (${atStart})`);
  check((await held()).join() === b, `LM Studio holds only the second model (${await held()})`);
  check(reg.usage('acme').loaded.join() === two, 'and only that one counts');
  check(events.includes('tenant.model.unload:ok'), 'the unload is in the audit log');

  // Two orgs use one model: when one org moves on, the other keeps it.
  const shared = add('globex', b, size.memoryMb);
  reply = await ask('globex', shared);
  check(reply === 'string', `a second org uses the same model (${reply})`);
  reply = await ask('acme', one);
  check(reply === 'string' && reg.usage('acme').loaded.join() === one, `the first org switches back (${reply})`);
  check(atStart.includes(b), 'LM Studio kept the model for the second org');
  check(reg.usage('globex').loaded.join() === shared, 'it counts for the second org');

  // LM Studio drops a model by itself to load the next one; the next one still gets its own real size.
  const third = add('initech', b);
  reply = await ask('initech', third);
  check(reply === 'string' && !(await held()).includes(a), `LM Studio dropped the first model by itself (${reply})`);
  const own = reg.model('initech', third);
  check(
    own.sizeKnown === true && own.vramMb + own.memoryMb > 1,
    `real size: ${own.vramMb} MB VRAM + ${own.memoryMb} MB RAM`
  );
} catch (err) {
  check(false, `no error: ${err?.stack ?? err}`);
} finally {
  await wipe().catch(() => {});
}
console.log(fails === 0 ? 'ALL PASS' : `${fails} FAILED`);
process.exit(fails === 0 ? 0 : 1);
