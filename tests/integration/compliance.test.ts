/**
 * UAS — Compliance (SG-007), audit reports (SG-019), license scanning (SG-021).
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import type { Executor } from '../../src/runtime/tool-executor.js';
import { AuditLog } from '../../src/security/audit-log.js';
import {
  applyRetention,
  buildAuditReport,
  renderReportPdf,
  writeEvidencePackage,
} from '../../src/security/compliance.js';
import { IdentityStore } from '../../src/security/identity.js';
import { incompatibility, listLicenseScans, scanLicenses } from '../../src/security/license-scan.js';
import { sha256 } from '../../src/security/signature.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-compliance-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function seedAudit(): AuditLog {
  const audit = new AuditLog({ dir: join(root, 'audit') });
  audit.record({ actor: 'alice', action: 'tool.call', target: 'read', outcome: 'ok' });
  audit.record({ actor: 'alice', action: 'approval.grant', target: 'command:npm test', outcome: 'ok' });
  audit.record({ actor: 'bob', action: 'policy.violation', target: 'https://x', outcome: 'denied' });
  audit.record({
    actor: 'bob',
    action: 'dlp.decision',
    target: 'https://y',
    outcome: 'block',
    context: { blocked: true },
  });
  return audit;
}

describe('SG-019 audit report + evidence package', () => {
  it('summarizes range, actors, actions, violations, approvals', () => {
    const audit = seedAudit();
    const r = buildAuditReport(audit.all);
    expect(r.totals).toEqual({ entries: 4, actors: 2, violations: 2, approvals: 1 });
    expect(r.range.since).toBe(audit.all[0]!.ts);
    expect(r.actors.find((a) => a.actor === 'alice')?.actions).toEqual({ 'tool.call': 1, 'approval.grant': 1 });
    expect(r.violations.map((e) => e.action)).toEqual(['policy.violation', 'dlp.decision']);
    expect(buildAuditReport(audit.all, { actor: 'alice' }).totals.violations).toBe(0);
    expect(buildAuditReport(audit.all, { since: '2999-01-01' }).totals.entries).toBe(0);
  });

  it('renders a valid PDF', () => {
    const pdf = renderReportPdf(buildAuditReport(seedAudit().all)).toString('latin1');
    expect(pdf.startsWith('%PDF-1.4')).toBe(true);
    expect(pdf.trimEnd().endsWith('%%EOF')).toBe(true);
    expect(pdf).toContain('(Policy violations \\(2\\)) Tj');
    // xref offset points at the xref table.
    const xref = Number(/startxref\n(\d+)/.exec(pdf)![1]);
    expect(pdf.slice(xref, xref + 4)).toBe('xref');
  });

  it('writes raw entries byte-for-byte with hashes, and never changes the log', () => {
    const audit = seedAudit();
    const before = readFileSync(audit.path);
    const out = join(root, 'evidence');
    writeEvidencePackage(audit.path, { actor: 'bob' }, out);
    expect(readFileSync(audit.path).equals(before)).toBe(true);
    const raw = readFileSync(join(out, 'audit-entries.jsonl'), 'utf8');
    const bobLines = before
      .toString()
      .split('\n')
      .filter((l) => l.includes('"actor":"bob"'));
    expect(raw).toBe(bobLines.map((l) => `${l}\n`).join(''));
    const manifest = JSON.parse(readFileSync(join(out, 'manifest.json'), 'utf8'));
    for (const f of ['report.json', 'report.pdf', 'audit-entries.jsonl']) {
      expect(manifest.files[f].sha256).toBe(sha256(readFileSync(join(out, f))));
    }
  });
});

describe('SG-007 retention', () => {
  it('purges old traces, sessions, artifacts, audit entries, and records it', () => {
    const audit = seedAudit();
    const storage = createStorage({ backend: 'memory' });
    const runtime = createRuntime({ provider: mockProvider({ responses: [] }), cwd: root, storage, audit });
    try {
      const old = new Date(Date.now() - 40 * 86_400_000);
      const traces = join(root, '.uas', 'traces');
      mkdirSync(traces, { recursive: true });
      writeFileSync(join(traces, 'old.jsonl'), '{}');
      writeFileSync(join(traces, 'new.jsonl'), '{}');
      utimesSync(join(traces, 'old.jsonl'), old, old);
      const art = join(root, '.uas', 'artifacts', 'build', 'v1');
      mkdirSync(art, { recursive: true });
      utimesSync(art, old, old);
      vi.useFakeTimers({ toFake: ['Date'] });
      vi.setSystemTime(old);
      runtime.sessions.createSession({}); // stale
      vi.useRealTimers();
      runtime.sessions.createSession({});

      const now = Date.now();
      const r = applyRetention({ traceDays: 30, sessionDays: 30, artifactDays: 30, auditDays: 30 }, runtime, now);
      expect(r).toEqual({ traces: 1, sessions: 1, artifacts: 1, audit: 0 });
      expect(existsSync(join(traces, 'new.jsonl'))).toBe(true);
      expect(runtime.sessions.listSessions()).toHaveLength(1);
      // Audit pruning: entries are "old" when the clock moves on.
      const later = applyRetention({ auditDays: 1 }, runtime, now + 2 * 86_400_000);
      expect(later.audit).toBeGreaterThan(0);
      const purges = audit.query({ action: 'retention.purge' });
      expect(purges).toHaveLength(1); // the first purge record was itself past retention
      expect(audit.all[0]!.action).toBe('retention.purge'); // only the record of the cut is left
      expect(new AuditLog({ dir: join(root, 'audit') }).size).toBe(audit.size); // persisted
      // seq keeps counting up after a prune.
      expect(audit.record({ action: 'x' }).seq).toBeGreaterThan(purges.at(-1)!.seq);
    } finally {
      runtime.close();
    }
  });

  it('keeps everything when no retention is set', () => {
    const audit = seedAudit();
    const runtime = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit,
    });
    try {
      expect(applyRetention({}, runtime, Date.now() + 1e12)).toEqual({
        traces: 0,
        sessions: 0,
        audit: 0,
        artifacts: 0,
      });
      expect(audit.query({ action: 'retention.purge' })).toHaveLength(0);
    } finally {
      runtime.close();
    }
  });
});

describe('SG-021 license scanning', () => {
  it('knows which licenses mix', () => {
    expect(incompatibility('MIT', 'GPL-3.0')).toContain('copyleft');
    expect(incompatibility('MIT', 'LGPL-2.1')).toBeUndefined();
    expect(incompatibility('MIT', 'MIT OR GPL-3.0')).toBeUndefined();
    expect(incompatibility('GPL-3.0', 'AGPL-3.0')).toContain('AGPL');
    expect(incompatibility('GPL-2.0-only', 'GPL-3.0')).toContain('GPL-2.0-only');
    expect(incompatibility('GPL-3.0', 'GPL-3.0-or-later')).toBeUndefined();
  });

  function project(): void {
    writeFileSync(
      join(root, 'package.json'),
      JSON.stringify({ license: 'MIT', dependencies: { gplthing: '1', nolic: '1', ok: '1' } })
    );
    writeFileSync(join(root, 'LICENSE'), 'MIT License\n\nCopyright (c) 2026 Acme Corp\n');
    mkdirSync(join(root, 'src'));
    writeFileSync(join(root, 'src', 'own.ts'), '// SPDX-License-Identifier: MIT\nexport const a = 1;\n');
    writeFileSync(join(root, 'src', 'gpl.ts'), '// SPDX-License-Identifier: GPL-3.0-only\nexport const b = 2;\n');
    writeFileSync(join(root, 'src', 'copied.ts'), '/* Copyright (c) 2019 Other Person */\nexport const c = 3;\n');
    writeFileSync(
      join(root, 'src', 'noted.ts'),
      '// SPDX-License-Identifier: Apache-2.0\n// Copyright 2020 Noted Inc\n'
    );
    writeFileSync(join(root, 'NOTICE'), 'src/noted.ts is from Noted Inc (Apache-2.0)\n');
    for (const [dep, lic] of [
      ['gplthing', 'GPL-2.0'],
      ['nolic', undefined],
      ['ok', 'ISC'],
    ] as const) {
      mkdirSync(join(root, 'node_modules', dep), { recursive: true });
      writeFileSync(join(root, 'node_modules', dep, 'package.json'), JSON.stringify(lic ? { license: lic } : {}));
    }
  }

  it('flags GPL contamination, missing attribution, unknown licenses; audits and stores the result', () => {
    project();
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const scan = scanLicenses(root, { audit, actor: 'alice' });
    const by = (k: string) =>
      scan.findings
        .filter((f) => f.kind === k)
        .map((f) => f.path)
        .sort();
    expect(scan.projectLicense).toBe('MIT');
    expect(by('incompatible-license')).toEqual(['node_modules/gplthing', 'src/gpl.ts']);
    expect(by('missing-attribution')).toEqual(['src/copied.ts']);
    expect(by('unknown-license')).toEqual(['node_modules/nolic']);
    const e = audit.query({ action: 'license.scan' });
    expect(e[0]).toMatchObject({ actor: 'alice', outcome: 'blocked' });
    expect(listLicenseScans(root, { kind: 'missing-attribution' })).toHaveLength(1);
    expect(listLicenseScans(root, { since: '2999-01-01' })).toHaveLength(0);
  });

  it('scans the files an agent writes, after the run', async () => {
    project();
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const writer: Executor = {
      definitions: () => [
        { name: 'write', description: 'write a file', parameters: { type: 'object', properties: {} } },
      ],
      async execute(_name, input) {
        writeFileSync(join(root, String(input['path'])), String(input['content']));
        return { ok: true, output: 'written' };
      },
    };
    const runtime = createRuntime({
      provider: mockProvider({
        responses: [
          toolCallResponse('c1', 'write', { path: 'src/gen.ts', content: '// SPDX-License-Identifier: AGPL-3.0\n' }),
          textResponse('done'),
        ],
      }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit,
    });
    try {
      await runtime.runTask({ task: 'write code', executor: writer, actor: 'bob' });
    } finally {
      runtime.close();
    }
    const [last] = listLicenseScans(root);
    expect(last).toMatchObject({ scope: 'generated', files: 1 });
    expect(last!.findings[0]).toMatchObject({ kind: 'incompatible-license', path: 'src/gen.ts' });
    expect(audit.query({ action: 'license.scan' })[0]).toMatchObject({ actor: 'bob', outcome: 'blocked' });
  });
});

describe('admin API', () => {
  it('serves the report (JSON + PDF), runs retention, runs and lists license scans', async () => {
    const audit = seedAudit();
    const storage = createStorage({ backend: 'memory' });
    const runtime = createRuntime({ provider: mockProvider({ responses: [] }), cwd: root, storage, audit });
    const identity = new IdentityStore({ storage, audit });
    const org = identity.createOrg('Acme');
    const admin = identity.createApiKey(identity.createUser({ name: 'a', role: 'admin', orgId: org.id }).id).key;
    const dev = identity.createApiKey(identity.createUser({ name: 'd', role: 'developer', orgId: org.id }).id).key;
    const server = new UasApiServer({ runtime, identity });
    const base = server.baseUrl(await server.listen());
    const get = (p: string, k = admin) => fetch(`${base}${p}`, { headers: { authorization: `Bearer ${k}` } });
    const post = (p: string) =>
      fetch(`${base}${p}`, {
        method: 'POST',
        headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
        body: '{}',
      });
    try {
      expect((await get('/api/v1/admin/report', dev)).status).toBe(403);
      const json = (await (await get('/api/v1/admin/report?actor=bob')).json()) as { totals: { violations: number } };
      expect(json.totals.violations).toBe(2);
      const pdf = await get('/api/v1/admin/report?format=pdf');
      expect(pdf.headers.get('content-type')).toBe('application/pdf');
      expect(
        Buffer.from(await pdf.arrayBuffer())
          .subarray(0, 8)
          .toString()
      ).toBe('%PDF-1.4');
      expect((await post('/api/v1/admin/retention')).status).toBe(200);
      writeFileSync(join(root, 'package.json'), JSON.stringify({ license: 'MIT' }));
      expect((await post('/api/v1/admin/license-scans')).status).toBe(201);
      const list = (await (await get('/api/v1/admin/license-scans')).json()) as { scans: unknown[] };
      expect(list.scans).toHaveLength(1);
    } finally {
      await server.close();
      runtime.close();
    }
  });
});
