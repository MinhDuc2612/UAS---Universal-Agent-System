#!/usr/bin/env node
// P0 dependency cycle detection + topological sort (build order).
const fs = require('fs');
const path = require('path');
const plan = fs.readFileSync(path.join(__dirname, '..', 'UASplan.md'), 'utf8');
const lines = plan.split('\n');
const rowRe = /^\|\s*([A-Z]{2,4}-\d{3})\s*\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|/;
const reqs = [];
for (const line of lines) {
  const m = line.match(rowRe);
  if (!m) continue;
  const [, id, name, pri, deps] = m.map((s) => s.trim());
  reqs.push({ id, name, pri, deps });
}
const p0 = reqs.filter((r) => r.pri === 'P0');
const p0ids = [...new Set(p0.map((r) => r.id))];

// adj: id -> its P0 dependencies
const adj = {};
for (const r of p0) {
  const ds = r.deps
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s && s !== '—');
  adj[r.id] = ds.filter((d) => p0ids.includes(d));
}

// Kahn's: inDeg[id] = number of P0 deps
const inDeg = {};
for (const id of p0ids) inDeg[id] = adj[id].length;
// dependents[d] = ids that depend on d
const dependents = {};
for (const id of p0ids)
  for (const d of adj[id]) {
    (dependents[d] = dependents[d] || []).push(id);
  }

const order = [];
const q = p0ids.filter((id) => inDeg[id] === 0).sort();
while (q.length) {
  const n = q.shift();
  order.push(n);
  for (const dep of dependents[n] || []) {
    inDeg[dep]--;
    if (inDeg[dep] === 0) q.push(dep);
  }
}
if (order.length !== p0ids.length) {
  const remaining = p0ids.filter((id) => !order.includes(id));
  console.log(`CYCLE DETECTED among: ${remaining.join(', ')}`);
  for (const r of remaining) console.log(`  ${r} deps: ${adj[r].join(',')}`);
  process.exit(1);
}
console.log(`NO CYCLES. P0 topological build order (${order.length} requirements):\n`);
order.forEach((id, i) => {
  const r = p0.find((x) => x.id === id);
  console.log(`  ${String(i + 1).padStart(2)}. ${id}: ${r.name}`);
});
