/**
 * UAS — Software license compliance scanning (SG-021).
 *
 * Scans generated and imported code against the project's license:
 *   - incompatible-license: copyleft code (GPL/AGPL, by SPDX header, license
 *     text, or a dependency's package.json) in a project under a different
 *     license ("GPL contamination"); AGPL in a GPL-2.0-only project
 *   - missing-attribution: a file under another license or another holder's
 *     copyright, with no entry in NOTICE / THIRD_PARTY_NOTICES / ATTRIBUTIONS
 *   - unknown-license: a dependency with no license field
 * Every scan is recorded in the audit log (`license.scan`) and appended to
 * `<cwd>/.uas/license-scans.jsonl`, where `listLicenseScans` can query it.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { detectLicense, extractLicenseText } from '../ecosystem/license.js';
import type { AuditLog } from './audit-log.js';

export type FindingKind = 'incompatible-license' | 'missing-attribution' | 'unknown-license';

export interface LicenseFinding {
  readonly kind: FindingKind;
  readonly severity: 'high' | 'medium' | 'low';
  readonly path: string;
  readonly license?: string;
  readonly detail: string;
}

export interface LicenseScan {
  readonly ts: string;
  readonly root: string;
  readonly projectLicense: string;
  readonly scope: 'project' | 'generated';
  readonly files: number;
  readonly dependencies: number;
  readonly findings: readonly LicenseFinding[];
}

const CODE = /\.(ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|c|h|cc|cpp|hpp|cs|rb|php|swift|scala|sh)$/;
const SKIP = new Set(['node_modules', '.git', '.uas', 'dist', 'build', 'coverage', 'reference']);
const NOTICE_FILES = [
  'NOTICE',
  'NOTICE.md',
  'NOTICE.txt',
  'THIRD_PARTY_NOTICES',
  'THIRD_PARTY_NOTICES.md',
  'ATTRIBUTIONS.md',
  'ATTRIBUTION.md',
];
const HEAD_BYTES = 4096;

/** Normalize an SPDX-ish id: "GPL-3.0-or-later" → "GPL-3.0-or-later"; "(MIT OR Apache-2.0)" kept. */
const norm = (id: string): string => id.trim().replace(/^\(|\)$/g, '');

const copyleft = (id: string): 'agpl' | 'gpl' | 'lgpl' | undefined => {
  const u = id.toUpperCase();
  if (u.includes('AGPL') || u.includes('AFFERO')) return 'agpl';
  if (u.includes('LGPL') || u.includes('LESSER')) return 'lgpl';
  if (u.includes('GPL') || u.includes('GENERAL PUBLIC')) return 'gpl';
  return undefined;
};

/** May code under `other` go into a project under `project`? (undefined = yes) */
export function incompatibility(project: string, other: string): string | undefined {
  const o = copyleft(other);
  if (o === undefined || o === 'lgpl') return undefined;
  const offersPermissive = / OR /i.test(other) && other.split(/ OR /i).some((part) => copyleft(part) === undefined);
  if (offersPermissive) return undefined; // dual-licensed: take the permissive side
  const p = copyleft(project);
  if (p === undefined) return `${other} code in a ${project} project (copyleft would cover the whole work)`;
  if (o === 'agpl' && p !== 'agpl') return `AGPL code in a ${project} project`;
  if (/GPL-2\.0(-only)?$/i.test(project) && /GPL-3/i.test(other)) return `GPL-3.0 code in a GPL-2.0-only project`;
  return undefined;
}

/** The project's license id: package.json "license", else the LICENSE file. */
export function projectLicense(root: string): string {
  const pkgPath = join(root, 'package.json');
  if (existsSync(pkgPath)) {
    const lic = (JSON.parse(readFileSync(pkgPath, 'utf8')) as { license?: unknown }).license;
    if (typeof lic === 'string' && lic !== '') return norm(lic);
  }
  const text = extractLicenseText(root);
  return text !== undefined ? detectLicense(text) : 'UNLICENSED';
}

/** The license a file declares (SPDX header or license text in its first 4 KB), if any. */
export function fileLicense(head: string): string | undefined {
  const spdx = /SPDX-License-Identifier:\s*([^\s*/]+(?:\s+(?:OR|AND|WITH)\s+[^\s*/]+)*)/.exec(head);
  if (spdx) return norm(spdx[1]!);
  if (/GNU AFFERO GENERAL PUBLIC LICENSE/i.test(head)) return 'AGPL-3.0';
  if (/GNU LESSER GENERAL PUBLIC LICENSE/i.test(head)) return 'LGPL-3.0';
  if (/GNU GENERAL PUBLIC LICENSE/i.test(head)) return /version 2/i.test(head) ? 'GPL-2.0' : 'GPL-3.0';
  if (/Licensed under the Apache License/i.test(head)) return 'Apache-2.0';
  if (/Permission is hereby granted, free of charge/i.test(head)) return 'MIT';
  return undefined;
}

const copyrightHolder = (head: string): string | undefined =>
  /Copyright\s*(?:\(c\)|©)?\s*(?:\d{4}(?:\s*[-–,]\s*\d{4})*\s*)?(.+)/i
    .exec(head)?.[1]
    ?.trim()
    .replace(/\*\/\s*$/, '')
    .trim();

function walk(root: string): string[] {
  const out: string[] = [];
  const visit = (dir: string): void => {
    for (const e of readdirSync(dir, { withFileTypes: true })) {
      if (e.isDirectory()) {
        if (!SKIP.has(e.name) && !e.name.startsWith('.')) visit(join(dir, e.name));
      } else if (e.isFile() && CODE.test(e.name)) out.push(relative(root, join(dir, e.name)));
    }
  };
  visit(root);
  return out;
}

export interface ScanOptions {
  /** Only these files (project-relative): the code an agent just wrote. Default: the whole project. */
  readonly files?: readonly string[];
  readonly audit?: AuditLog;
  readonly actor?: string;
  /** Skip the dependency check (generated-code scans). */
  readonly dependencies?: boolean;
}

export function scanLicenses(root: string, options: ScanOptions = {}): LicenseScan {
  const project = projectLicense(root);
  const own = (() => {
    const text = extractLicenseText(root);
    return text !== undefined ? copyrightHolder(text) : undefined;
  })();
  const notices = NOTICE_FILES.map((n) => join(root, n))
    .filter((p) => existsSync(p))
    .map((p) => readFileSync(p, 'utf8'))
    .join('\n');
  const findings: LicenseFinding[] = [];
  const files = options.files ?? walk(root);

  for (const rel of files) {
    const abs = join(root, rel);
    if (!existsSync(abs) || !statSync(abs).isFile()) continue;
    const head = readFileSync(abs, 'utf8').slice(0, HEAD_BYTES);
    const lic = fileLicense(head);
    const holder = copyrightHolder(head);
    if (lic !== undefined) {
      const why = incompatibility(project, lic);
      if (why !== undefined) {
        findings.push({ kind: 'incompatible-license', severity: 'high', path: rel, license: lic, detail: why });
        continue;
      }
    }
    const foreignLicense = lic !== undefined && lic !== project;
    const foreignHolder = holder !== undefined && own !== undefined && !own.includes(holder) && !holder.includes(own);
    if (
      (foreignLicense || foreignHolder) &&
      !notices.includes(rel) &&
      !(holder !== undefined && notices.includes(holder))
    ) {
      findings.push({
        kind: 'missing-attribution',
        severity: 'medium',
        path: rel,
        ...(lic !== undefined ? { license: lic } : {}),
        detail: `${holder !== undefined ? `"${holder}"` : lic} needs an entry in NOTICE / THIRD_PARTY_NOTICES`,
      });
    }
  }

  let dependencies = 0;
  const pkgPath = join(root, 'package.json');
  if (options.dependencies !== false && options.files === undefined && existsSync(pkgPath)) {
    const pkg = JSON.parse(readFileSync(pkgPath, 'utf8')) as { dependencies?: Record<string, string> };
    for (const dep of Object.keys(pkg.dependencies ?? {})) {
      dependencies++;
      const depPkg = join(root, 'node_modules', dep, 'package.json');
      if (!existsSync(depPkg)) continue;
      const raw = (JSON.parse(readFileSync(depPkg, 'utf8')) as { license?: unknown }).license;
      const lic = typeof raw === 'string' ? norm(raw) : undefined;
      if (lic === undefined) {
        findings.push({
          kind: 'unknown-license',
          severity: 'low',
          path: `node_modules/${dep}`,
          detail: 'no license field',
        });
        continue;
      }
      const why = incompatibility(project, lic);
      if (why !== undefined) {
        findings.push({
          kind: 'incompatible-license',
          severity: 'high',
          path: `node_modules/${dep}`,
          license: lic,
          detail: why,
        });
      }
    }
  }

  const scan: LicenseScan = {
    ts: new Date().toISOString(),
    root,
    projectLicense: project,
    scope: options.files !== undefined ? 'generated' : 'project',
    files: files.length,
    dependencies,
    findings,
  };
  mkdirSync(join(root, '.uas'), { recursive: true });
  appendFileSync(join(root, '.uas', 'license-scans.jsonl'), `${JSON.stringify(scan)}\n`);
  options.audit?.record({
    ...(options.actor !== undefined ? { actor: options.actor } : {}),
    action: 'license.scan',
    target: root,
    outcome: findings.some((f) => f.severity === 'high') ? 'blocked' : findings.length > 0 ? 'warn' : 'ok',
    context: {
      scope: scan.scope,
      files: scan.files,
      incompatible: findings.filter((f) => f.kind === 'incompatible-license').map((f) => f.path),
      missingAttribution: findings.filter((f) => f.kind === 'missing-attribution').map((f) => f.path),
    },
  });
  return scan;
}

/** Past scans, newest first, optionally only those since `since` or with a finding of `kind`. */
export function listLicenseScans(root: string, filter: { since?: string; kind?: FindingKind } = {}): LicenseScan[] {
  const path = join(root, '.uas', 'license-scans.jsonl');
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split('\n')
    .filter((l) => l.trim() !== '')
    .map((l) => JSON.parse(l) as LicenseScan)
    .filter((s) => filter.since === undefined || s.ts >= filter.since)
    .filter((s) => filter.kind === undefined || s.findings.some((f) => f.kind === filter.kind))
    .reverse();
}
