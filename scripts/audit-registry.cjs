#!/usr/bin/env node
// UAS P0 Registry Audit — parses UASplan.md requirement tables and validates:
// unique IDs, valid priorities, dependency integrity, acceptance criteria presence, counts.
const fs = require('fs');
const path = require('path');

const plan = fs.readFileSync(path.join(__dirname, '..', 'UASplan.md'), 'utf8');
const lines = plan.split('\n');

// Match requirement rows: | ID | Name | Priority | Deps | Status | Acceptance |
const rowRe = /^\|\s*([A-Z]{2,4}-\d{3})\s*\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|/;
const reqs = [];
const seen = new Map();

for (const line of lines) {
  const m = line.match(rowRe);
  if (!m) continue;
  const [, id, name, pri, deps, status, acc] = m.map((s) => s.trim());
  if (seen.has(id)) {
    console.error(`DUPLICATE ID: ${id}`);
  }
  seen.set(id, true);
  reqs.push({ id, name, pri, deps, status, acc });
}

console.log(`Total requirements parsed: ${reqs.length}`);

// 1. Unique IDs
const ids = reqs.map((r) => r.id);
const dupes = ids.filter((v, i) => ids.indexOf(v) !== i);
console.log(`\n[1] Unique IDs: ${dupes.length === 0 ? 'PASS (no duplicates)' : 'FAIL: ' + dupes.join(',')}`);

// 2. Valid priorities
const validPrio = new Set(['P0', 'P1', 'P2', 'Optional']);
const badPrio = reqs.filter((r) => !validPrio.has(r.pri));
console.log(
  `[2] Valid priorities: ${badPrio.length === 0 ? 'PASS' : 'FAIL: ' + badPrio.map((r) => r.id + '=' + r.pri).join(',')}`
);

// 3. Dependency integrity
const idSet = new Set(ids);
const brokenDeps = [];
for (const r of reqs) {
  if (r.deps === '—' || r.deps === '-' || r.deps === '') continue;
  const depList = r.deps
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== '—');
  for (const d of depList) {
    if (!idSet.has(d)) brokenDeps.push(`${r.id} -> ${d} (MISSING)`);
  }
}
console.log(
  `[3] Dependency integrity: ${brokenDeps.length === 0 ? 'PASS (all deps resolve)' : 'FAIL:\n   ' + brokenDeps.join('\n   ')}`
);

// 4. Acceptance criteria present + non-trivial
const weakAcc = reqs.filter((r) => r.acc.length < 20);
console.log(
  `[4] Acceptance criteria: ${weakAcc.length === 0 ? 'PASS (all non-empty)' : 'WEAK (<20 chars): ' + weakAcc.map((r) => r.id).join(',')}`
);

// 5. Counts by priority
const counts = { P0: 0, P1: 0, P2: 0, Optional: 0 };
for (const r of reqs) counts[r.pri] = (counts[r.pri] || 0) + 1;
console.log(
  `\n[5] Counts: P0=${counts.P0} P1=${counts.P1} P2=${counts.P2} Optional=${counts.Optional} TOTAL=${reqs.length}`
);

// 6. Cross-check stated total
const stated = plan.match(/Total: (\d+) requirements/);
const statedLine = plan.match(/\((\d+) P0 · (\d+) P1 · (\d+) P2 · (\d+) Optional\)/);
console.log(`[6] Stated total in doc: ${stated ? stated[1] : 'NOT FOUND'}`);
if (statedLine) {
  const [, s0, s1, s2, so] = statedLine.map(Number);
  const match = s0 === counts.P0 && s1 === counts.P1 && s2 === counts.P2 && so === counts.Optional ? 'PASS' : 'FAIL';
  console.log(`    Stated breakdown: P0=${s0} P1=${s1} P2=${s2} Opt=${so} -> ${match}`);
}

// 7. By domain
const domains = {};
for (const r of reqs) {
  const dom = r.id.split('-')[0];
  domains[dom] = (domains[dom] || 0) + 1;
}
console.log(
  `\n[7] By domain: ${Object.entries(domains)
    .map(([k, v]) => `${k}=${v}`)
    .join(' ')}`
);

// 8. P0 requirement list (for planning)
console.log(`\n[8] P0 requirements (${counts.P0}):`);
reqs.filter((r) => r.pri === 'P0').forEach((r) => console.log(`    ${r.id}: ${r.name} [deps: ${r.deps}]`));

// 9. Status check — ensure none falsely marked complete
const markedDone = reqs.filter((r) => r.status.includes('✅'));
console.log(
  `\n[9] Marked complete (✅): ${markedDone.length === 0 ? 'NONE (correct — nothing implemented yet)' : 'WARNING: ' + markedDone.map((r) => r.id).join(',')}`
);

// 10. 646 tests misrepresentation check
const t646 = plan.match(/646/g);
console.log(`\n[10] "646" mentions in plan: ${t646 ? t646.length : 0}`);
