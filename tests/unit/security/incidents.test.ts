/**
 * UAS — Incident log (IF-010 / SG-009): incidents are derived from the audit
 * log (alerts, kill switch) plus manual open/resolve entries, and queryable
 * with `uas incident`.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { AuditLog, type AuditEntry } from '../../../src/security/audit-log.js';
import { incidents } from '../../../src/security/incidents.js';
import { mockProvider } from '../runtime/mock-provider.js';

let seq = 0;
const entry = (e: Omit<AuditEntry, 'seq' | 'ts'> & { seq?: number }): AuditEntry => {
  seq = e.seq ?? seq + 1;
  return { ...e, seq, ts: `2026-12-12T10:00:${String(seq).padStart(2, '0')}.000Z` };
};
const alert = (actor: string, severity: string, kind = 'unauthorized-transmission', target = 'https://evil.example') =>
  entry({ actor, action: 'alert.raised', target, outcome: severity, context: { kind, dataType: 'aws-key' } });

beforeEach(() => {
  seq = 0;
});

describe('incidents(): derived from the audit log', () => {
  it('an alert opens an incident; more alerts of the same kind by the same actor join it, severity rises', () => {
    const list = incidents([alert('agent-a', 'medium'), alert('agent-a', 'critical'), alert('agent-a', 'high')]);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'inc-1', status: 'open', severity: 'critical', openedBy: 'agent-a' });
    expect(list[0]!.title).toContain('unauthorized-transmission');
    expect(list[0]!.title).toContain('agent-a');
    expect(list[0]!.events.map((e) => e.seq)).toEqual([1, 2, 3]);
  });

  it('another actor or another kind is another incident; unrelated entries are ignored', () => {
    const list = incidents([
      alert('agent-a', 'high'),
      entry({ actor: 'agent-a', action: 'tool.call', target: 'read', outcome: 'ok' }),
      alert('agent-b', 'high'),
      alert('agent-a', 'high', 'export-failure'),
    ]);
    expect(list.map((i) => i.id)).toEqual(['inc-1', 'inc-3', 'inc-4']);
  });

  it('the kill switch opens a critical incident with its reason', () => {
    const [i] = incidents([
      entry({ actor: 'duc', action: 'killswitch.engage', target: 'all-agents', context: { reason: 'agent loops' } }),
    ]);
    expect(i).toMatchObject({ severity: 'critical', status: 'open', openedBy: 'duc' });
    expect(i!.title).toContain('agent loops');
  });

  it('resolve closes it; the next alert of that kind opens a new incident', () => {
    const list = incidents([
      alert('agent-a', 'high'),
      entry({ actor: 'duc', action: 'incident.resolve', target: 'inc-1', context: { note: 'key rotated' } }),
      alert('agent-a', 'high'),
    ]);
    expect(list.map((i) => [i.id, i.status])).toEqual([
      ['inc-1', 'resolved'],
      ['inc-3', 'open'],
    ]);
    expect(list[0]).toMatchObject({ resolvedBy: 'duc', resolution: 'key rotated' });
  });

  it('a manual incident never joins others; a bad severity becomes medium; a stray resolve is ignored', () => {
    const list = incidents([
      entry({
        actor: 'duc',
        action: 'incident.open',
        target: 'manual',
        context: { title: 'Laptop lost', severity: 'x' },
      }),
      entry({ actor: 'duc', action: 'incident.open', target: 'manual', context: { title: 'Laptop lost' } }),
      entry({ actor: 'duc', action: 'incident.resolve', target: 'inc-99', context: { note: 'n' } }),
    ]);
    expect(list.map((i) => [i.id, i.title, i.severity, i.status])).toEqual([
      ['inc-1', 'Laptop lost', 'medium', 'open'],
      ['inc-2', 'Laptop lost', 'medium', 'open'],
    ]);
  });

  it('two writers that repeat a seq still get two ids', () => {
    const list = incidents([alert('agent-a', 'high'), { ...alert('agent-b', 'high'), seq: 1 }]);
    expect(new Set(list.map((i) => i.id)).size).toBe(2);
  });
});

describe('uas incident', () => {
  let root: string;
  let runtime: UasRuntime;
  let audit: AuditLog;
  let out: string[];
  let err: string[];
  let ctx: CliContext;
  const run = (...argv: string[]) => createCli().execute('incident', argv, ctx);

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'uas-incident-'));
    audit = new AuditLog({ dir: join(root, 'audit') });
    runtime = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit,
      config: loadConfig({ cwd: root, globalDir: join(root, 'g'), env: {}, session: { homeDir: join(root, 'h') } }),
    });
    out = [];
    err = [];
    ctx = { cwd: root, config: runtime.config, out: (l) => void out.push(l), err: (l) => void err.push(l), runtime };
  });
  afterEach(() => {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('lists open incidents from alerts, as text and as JSON', async () => {
    audit.record({
      actor: 'agent-a',
      action: 'alert.raised',
      target: 'https://x.example',
      outcome: 'high',
      context: { kind: 'unauthorized-transmission' },
    });
    expect(await run()).toBe(0);
    expect(out.join('\n')).toMatch(/inc-1\s+open\s+high/);
    out = [];
    expect(await run('list', '--json')).toBe(0);
    expect(JSON.parse(out.join(''))).toMatchObject([{ id: 'inc-1', status: 'open', severity: 'high' }]);
  });

  it('open, show and resolve a manual incident; each step is in the audit log', async () => {
    expect(await run('open', 'Laptop', 'lost', '--severity', 'critical')).toBe(0);
    const opened = audit.query({ action: 'incident.open' });
    expect(opened).toHaveLength(1);
    expect(opened[0]!.context).toMatchObject({ title: 'Laptop lost', severity: 'critical' });
    const id = `inc-${opened[0]!.seq}`;
    expect(out.join('\n')).toContain(id);

    out = [];
    expect(await run('show', id)).toBe(0);
    expect(out.join('\n')).toContain('Laptop lost');
    expect(out.join('\n')).toContain('incident.open');

    expect(await run('resolve', id)).toBe(2); // a resolution note is required
    expect(await run('resolve', id, '--note', 'tokens revoked')).toBe(0);
    expect(audit.query({ action: 'incident.resolve' })[0]).toMatchObject({
      target: id,
      context: { note: 'tokens revoked' },
    });
    expect(await run('resolve', id, '--note', 'again')).toBe(1); // already resolved

    out = [];
    expect(await run('list')).toBe(0);
    expect(out.join('\n')).not.toContain(id);
    expect(await run('list', '--all')).toBe(0);
    expect(out.join('\n')).toMatch(new RegExp(`${id}\\s+resolved`));
  });

  it('refuses bad input', async () => {
    expect(await run('open', 'x', '--severity', 'low')).toBe(2);
    expect(await run('open')).toBe(2);
    expect(await run('show', 'inc-404')).toBe(1);
    expect(await run('resolve', 'inc-404', '--note', 'n')).toBe(1);
    expect(await run('dance')).toBe(2);
    expect(audit.query({ action: ['incident.open', 'incident.resolve'] })).toHaveLength(0);
  });
});
