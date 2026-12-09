/**
 * UAS — Compliance & governance (SG-007) and audit reports (SG-019).
 *
 * - `buildAuditReport`: time range, per-actor action summary, policy
 *   violations, and approval records, from the audit log (SG-012).
 * - `renderReportPdf`: the same report as a plain PDF (no dependency).
 * - `writeEvidencePackage`: report.json + report.pdf + the raw audit lines in
 *   range (byte-for-byte) + manifest.json with SHA-256 of each file.
 *   Report generation only reads the audit log.
 * - `applyRetention`: delete traces, sessions, artifacts, and audit entries
 *   older than config `retention`; each purge is audited (`retention.purge`).
 */
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditEntry, AuditLog } from './audit-log.js';
import { sha256 } from './signature.js';

/** Actions (or a bad outcome) that count as a policy violation in a report. */
const VIOLATIONS = ['policy.violation', 'access.denied', 'classification.block', 'alert.raised', 'secret.access'];
const BAD = new Set(['denied', 'blocked', 'block']);

export interface ReportFilter {
  readonly since?: string;
  readonly until?: string;
  readonly actor?: string;
}

export interface AuditReport {
  readonly generatedAt: string;
  readonly range: { readonly since: string; readonly until: string };
  readonly filter: { readonly actor?: string };
  readonly totals: {
    readonly entries: number;
    readonly actors: number;
    readonly violations: number;
    readonly approvals: number;
  };
  readonly actors: readonly {
    readonly actor: string;
    readonly entries: number;
    readonly actions: Record<string, number>;
  }[];
  readonly actions: Record<string, number>;
  readonly violations: readonly AuditEntry[];
  readonly approvals: readonly AuditEntry[];
}

const isViolation = (e: AuditEntry): boolean =>
  VIOLATIONS.some((a) => e.action.startsWith(a)) ||
  (e.action === 'dlp.decision' && e.context?.['blocked'] === true) ||
  BAD.has(e.outcome ?? '');

export function inRange(e: AuditEntry, f: ReportFilter): boolean {
  if (f.since !== undefined && e.ts < f.since) return false;
  if (f.until !== undefined && e.ts > f.until) return false;
  if (f.actor !== undefined && e.actor !== f.actor) return false;
  return true;
}

export function buildAuditReport(all: readonly AuditEntry[], filter: ReportFilter = {}): AuditReport {
  const entries = all.filter((e) => inRange(e, filter));
  const byActor = new Map<string, { entries: number; actions: Record<string, number> }>();
  const actions: Record<string, number> = {};
  for (const e of entries) {
    const actor = e.actor ?? 'system';
    const a = byActor.get(actor) ?? { entries: 0, actions: {} };
    a.entries += 1;
    a.actions[e.action] = (a.actions[e.action] ?? 0) + 1;
    byActor.set(actor, a);
    actions[e.action] = (actions[e.action] ?? 0) + 1;
  }
  const violations = entries.filter(isViolation);
  const approvals = entries.filter((e) => e.action.startsWith('approval.') || e.action === 'review.override');
  return {
    generatedAt: new Date().toISOString(),
    range: { since: filter.since ?? entries[0]?.ts ?? '', until: filter.until ?? entries.at(-1)?.ts ?? '' },
    filter: filter.actor !== undefined ? { actor: filter.actor } : {},
    totals: {
      entries: entries.length,
      actors: byActor.size,
      violations: violations.length,
      approvals: approvals.length,
    },
    actors: [...byActor].map(([actor, v]) => ({ actor, ...v })).sort((a, b) => b.entries - a.entries),
    actions,
    violations,
    approvals,
  };
}

/** Report as text lines (PDF body). */
function reportLines(r: AuditReport): string[] {
  const line = (e: AuditEntry): string =>
    `${e.ts}  ${e.actor ?? 'system'}  ${e.action}  ${e.target ?? ''}  ${e.outcome ?? ''}`.slice(0, 110);
  return [
    `Generated: ${r.generatedAt}`,
    `Range: ${r.range.since || '(start)'} .. ${r.range.until || '(end)'}${r.filter.actor ? `   Actor: ${r.filter.actor}` : ''}`,
    `Entries: ${r.totals.entries}   Actors: ${r.totals.actors}   Violations: ${r.totals.violations}   Approvals: ${r.totals.approvals}`,
    '',
    'Actions by actor',
    ...r.actors.flatMap((a) => [
      `  ${a.actor} (${a.entries})`,
      ...Object.entries(a.actions).map(([k, n]) => `      ${k}: ${n}`),
    ]),
    '',
    `Policy violations (${r.violations.length})`,
    ...r.violations.map((e) => `  ${line(e)}`),
    '',
    `Approval records (${r.approvals.length})`,
    ...r.approvals.map((e) => `  ${line(e)}`),
  ];
}

/** A minimal PDF 1.4: Helvetica text, 54 lines per page. */
export function renderPdf(title: string, lines: readonly string[]): Buffer {
  const esc = (s: string): string =>
    s
      .replace(/[^\x20-\x7e]/g, '?')
      .replace(/\\/g, '\\\\')
      .replace(/\(/g, '\\(')
      .replace(/\)/g, '\\)');
  const perPage = 54;
  const pages: string[][] = [];
  const body = [title, '', ...lines];
  for (let i = 0; i < body.length; i += perPage) pages.push(body.slice(i, i + perPage));
  if (pages.length === 0) pages.push([title]);

  const objects: string[] = [];
  const add = (o: string): number => objects.push(o); // 1-based object number
  add('<< /Type /Catalog /Pages 2 0 R >>');
  add(''); // pages tree, filled below
  add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>');
  const kids: number[] = [];
  for (const page of pages) {
    const text = page.map((l, i) => `${i === 0 ? '' : 'T* '}(${esc(l)}) Tj`).join('\n');
    const stream = `BT /F1 9 Tf 12 TL 40 800 Td\n${text}\nET`;
    const content = add(`<< /Length ${Buffer.byteLength(stream)} >>\nstream\n${stream}\nendstream`);
    kids.push(
      add(
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Resources << /Font << /F1 3 0 R >> >> /Contents ${content} 0 R >>`
      )
    );
  }
  objects[1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;

  let out = '%PDF-1.4\n';
  const offsets: number[] = [];
  objects.forEach((o, i) => {
    offsets.push(Buffer.byteLength(out));
    out += `${i + 1} 0 obj\n${o}\nendobj\n`;
  });
  const xref = Buffer.byteLength(out);
  out += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const off of offsets) out += `${String(off).padStart(10, '0')} 00000 n \n`;
  out += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

export function renderReportPdf(report: AuditReport): Buffer {
  return renderPdf('UAS audit report', reportLines(report));
}

/**
 * Write report.json, report.pdf, the raw audit lines in range, and a
 * manifest with SHA-256 hashes into `outDir`. Reads the log; never writes it.
 */
export function writeEvidencePackage(auditPath: string, filter: ReportFilter, outDir: string): AuditReport {
  const raw = existsSync(auditPath) ? readFileSync(auditPath, 'utf8') : '';
  const kept: string[] = [];
  const entries: AuditEntry[] = [];
  for (const line of raw.split('\n')) {
    if (line.trim() === '') continue;
    try {
      const e = JSON.parse(line) as AuditEntry;
      entries.push(e);
      if (inRange(e, filter)) kept.push(line);
    } catch {
      // a damaged line is not evidence of anything
    }
  }
  const report = buildAuditReport(entries, filter);
  mkdirSync(outDir, { recursive: true });
  const files: Record<string, Buffer> = {
    'report.json': Buffer.from(`${JSON.stringify(report, null, 2)}\n`),
    'report.pdf': renderReportPdf(report),
    'audit-entries.jsonl': Buffer.from(kept.map((l) => `${l}\n`).join('')),
  };
  for (const [name, data] of Object.entries(files)) writeFileSync(join(outDir, name), data);
  const manifest = {
    generatedAt: report.generatedAt,
    source: auditPath,
    filter,
    files: Object.fromEntries(Object.entries(files).map(([n, d]) => [n, { bytes: d.length, sha256: sha256(d) }])),
  };
  writeFileSync(join(outDir, 'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`);
  return report;
}

export interface RetentionConfig {
  readonly traceDays?: number | undefined;
  readonly sessionDays?: number | undefined;
  readonly auditDays?: number | undefined;
  readonly artifactDays?: number | undefined;
}

export interface RetentionTargets {
  readonly cwd: string;
  readonly audit: AuditLog;
  readonly sessions: {
    listSessions(): readonly { id: string; updatedAt: number }[];
    deleteSession(id: string): boolean;
  };
}

export interface RetentionResult {
  readonly traces: number;
  readonly sessions: number;
  readonly audit: number;
  readonly artifacts: number;
}

const DAY = 86_400_000;

/** Delete entries under `dir` (files or dirs) whose mtime is before `cutoff`. */
function purgeOlder(dir: string, cutoff: number, depth = 0): number {
  if (!existsSync(dir)) return 0;
  let n = 0;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = statSync(p);
    if (depth === 0 && st.isDirectory()) {
      n += purgeOlder(p, cutoff, depth + 1); // artifacts/<name>/v<n>
      continue;
    }
    if (st.mtimeMs < cutoff) {
      rmSync(p, { recursive: true, force: true });
      n++;
    }
  }
  return n;
}

/** Enforce retention (SG-007). Absent settings keep data forever. */
export function applyRetention(
  config: RetentionConfig,
  t: RetentionTargets,
  now: number = Date.now(),
  actor = 'retention'
): RetentionResult {
  const before = (days: number | undefined): number | undefined => (days === undefined ? undefined : now - days * DAY);
  const traceCut = before(config.traceDays);
  const sessionCut = before(config.sessionDays);
  const auditCut = before(config.auditDays);
  const artifactCut = before(config.artifactDays);

  const traces = traceCut === undefined ? 0 : purgeOlder(join(t.cwd, '.uas', 'traces'), traceCut, 1);
  let sessions = 0;
  if (sessionCut !== undefined) {
    for (const s of t.sessions.listSessions())
      if (s.updatedAt < sessionCut && t.sessions.deleteSession(s.id)) sessions++;
  }
  const artifacts = artifactCut === undefined ? 0 : purgeOlder(join(t.cwd, '.uas', 'artifacts'), artifactCut);
  const audit = auditCut === undefined ? 0 : t.audit.prune(new Date(auditCut).toISOString());
  const result = { traces, sessions, audit, artifacts };
  if (traces + sessions + audit + artifacts > 0) {
    t.audit.record({ actor, action: 'retention.purge', target: t.cwd, outcome: 'ok', context: { ...result, config } });
  }
  return result;
}
