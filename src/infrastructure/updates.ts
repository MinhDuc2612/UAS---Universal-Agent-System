/**
 * UAS — Secure offline updates (IF-012): signed update files or removable media.
 *
 * A `.uasupdate` file is JSON: the new version, every file (base64), a
 * SHA-256 over them, and an Ed25519 signature over
 * "uas-update\n<version>\n<sha256>". `applyUpdate` checks the checksum and
 * the signature (config `updates.publicKey`) before it touches anything; a
 * failure blocks the install. It backs up every file it will replace, writes
 * the new ones, and runs a health check; if that fails, the backup is put
 * back (rollback). All steps are audited (update.*).
 */
import {
  cpSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { dirname, isAbsolute, join, normalize, relative } from 'node:path';
import { z } from 'zod';
import type { AuditLog } from '../security/audit-log.js';
import { sha256, signData, verifyData } from '../security/signature.js';

export const UpdateBundleSchema = z.object({
  format: z.literal(1),
  product: z.literal('uas'),
  version: z.string().regex(/^\d+\.\d+\.\d+$/),
  createdAt: z.string(),
  files: z.record(z.string(), z.string()),
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  signature: z.string(),
});
export type UpdateBundle = z.infer<typeof UpdateBundleSchema>;

export class UpdateError extends Error {}

const VERSION_FILE = '.uas-version';
const BACKUPS = '.uas-backup';
const SKIP = new Set(['.git', 'node_modules', BACKUPS, '.uas']);

const digest = (version: string, files: Record<string, string>): string =>
  sha256(
    JSON.stringify({
      product: 'uas',
      version,
      files: Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b))),
    })
  );
const signed = (version: string, hash: string): string => `uas-update\n${version}\n${hash}`;

export function compareVersions(a: string, b: string): number {
  const pa = a.split('.').map(Number);
  const pb = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if ((pa[i] ?? 0) !== (pb[i] ?? 0)) return (pa[i] ?? 0) - (pb[i] ?? 0);
  return 0;
}

/** Release side: pack every file under `dir` and sign it. */
export function buildUpdate(dir: string, version: string, privateKeyPem: string): UpdateBundle {
  const files: Record<string, string> = {};
  const walk = (d: string): void => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      if (SKIP.has(e.name)) continue;
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile()) files[relative(dir, p).split('\\').join('/')] = readFileSync(p).toString('base64');
    }
  };
  walk(dir);
  return packUpdate(version, files, privateKeyPem);
}

/** Sign a set of files (path → base64) as an update bundle. */
export function packUpdate(version: string, files: Record<string, string>, privateKeyPem: string): UpdateBundle {
  const hash = digest(version, files);
  return {
    format: 1,
    product: 'uas',
    version,
    createdAt: new Date().toISOString(),
    files,
    sha256: hash,
    signature: signData(signed(version, hash), privateKeyPem),
  };
}

/** Parse + checksum + signature + path safety. Throws UpdateError. */
export function verifyUpdate(raw: unknown, publicKeyPem: string): UpdateBundle {
  const parsed = UpdateBundleSchema.safeParse(raw);
  if (!parsed.success) throw new UpdateError('not a UAS update file');
  const b = parsed.data;
  if (digest(b.version, b.files) !== b.sha256)
    throw new UpdateError('checksum mismatch: the file was changed or damaged');
  if (!verifyData(signed(b.version, b.sha256), b.signature, publicKeyPem)) {
    throw new UpdateError('bad signature: not signed by the configured update key');
  }
  for (const p of Object.keys(b.files)) {
    const n = normalize(p);
    if (isAbsolute(p) || n.startsWith('..') || n.split(/[\\/]/).includes('..'))
      throw new UpdateError(`unsafe path ${p}`);
  }
  return b;
}

export function installedVersion(installDir: string): string {
  const v = join(installDir, VERSION_FILE);
  if (existsSync(v)) return readFileSync(v, 'utf8').trim();
  const pkg = join(installDir, 'package.json');
  return existsSync(pkg)
    ? String((JSON.parse(readFileSync(pkg, 'utf8')) as { version?: string }).version ?? '0.0.0')
    : '0.0.0';
}

/** Newest valid-looking update files in a folder (e.g. a USB stick), newest first. */
export function findUpdates(dir: string): { path: string; version: string }[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((f) => f.endsWith('.uasupdate'))
    .flatMap((f) => {
      try {
        const v = (JSON.parse(readFileSync(join(dir, f), 'utf8')) as { version?: unknown }).version;
        return typeof v === 'string' ? [{ path: join(dir, f), version: v }] : [];
      } catch {
        return [];
      }
    })
    .sort((a, b) => compareVersions(b.version, a.version));
}

export interface ApplyOptions {
  readonly installDir: string;
  readonly publicKey: string | undefined;
  readonly audit?: AuditLog;
  readonly actor?: string;
  /** Runs after the files are written; false or a throw rolls the update back. */
  readonly healthCheck?: (installDir: string) => boolean | Promise<boolean>;
}

export interface ApplyResult {
  readonly applied: boolean;
  readonly from: string;
  readonly to: string;
  readonly files: number;
}

export async function applyUpdate(raw: unknown, o: ApplyOptions): Promise<ApplyResult> {
  const actor = o.actor !== undefined ? { actor: o.actor } : {};
  const from = installedVersion(o.installDir);
  let b: UpdateBundle;
  try {
    if (!o.publicKey) throw new UpdateError('no update key: set config updates.publicKey');
    b = verifyUpdate(raw, o.publicKey);
  } catch (err) {
    o.audit?.record({
      ...actor,
      action: 'update.verify',
      target: o.installDir,
      outcome: 'denied',
      context: { error: String(err) },
    });
    throw err;
  }
  o.audit?.record({
    ...actor,
    action: 'update.verify',
    target: o.installDir,
    outcome: 'ok',
    context: { version: b.version },
  });
  if (compareVersions(b.version, from) <= 0) return { applied: false, from, to: b.version, files: 0 };

  // Back up what will be replaced; note what is new so rollback can remove it.
  const backup = join(o.installDir, BACKUPS, `${from}-${Date.now()}`);
  mkdirSync(join(backup, 'files'), { recursive: true });
  const created: string[] = [];
  for (const p of [...Object.keys(b.files), VERSION_FILE]) {
    const src = join(o.installDir, p);
    if (existsSync(src)) {
      mkdirSync(dirname(join(backup, 'files', p)), { recursive: true });
      cpSync(src, join(backup, 'files', p));
    } else created.push(p);
  }
  writeFileSync(join(backup, 'backup.json'), JSON.stringify({ from, to: b.version, created }));

  try {
    for (const [p, data] of Object.entries(b.files)) {
      const dst = join(o.installDir, p);
      mkdirSync(dirname(dst), { recursive: true });
      const tmp = `${dst}.uas-tmp`;
      writeFileSync(tmp, Buffer.from(data, 'base64'), { mode: statMode(dst) });
      renameSync(tmp, dst);
    }
    writeFileSync(join(o.installDir, VERSION_FILE), `${b.version}\n`);
    if (o.healthCheck && !(await o.healthCheck(o.installDir))) throw new UpdateError('health check failed');
  } catch (err) {
    restore(o.installDir, backup);
    o.audit?.record({
      ...actor,
      action: 'update.rollback',
      target: o.installDir,
      outcome: 'ok',
      context: { from: b.version, to: from, error: String(err) },
    });
    throw new UpdateError(`update ${b.version} failed and was rolled back: ${(err as Error).message}`);
  }
  o.audit?.record({
    ...actor,
    action: 'update.apply',
    target: o.installDir,
    outcome: 'ok',
    context: { from, to: b.version, files: Object.keys(b.files).length, sha256: b.sha256 },
  });
  return { applied: true, from, to: b.version, files: Object.keys(b.files).length };
}

const statMode = (p: string): number => (existsSync(p) ? statSync(p).mode & 0o777 : 0o644);

function restore(installDir: string, backup: string): void {
  const meta = JSON.parse(readFileSync(join(backup, 'backup.json'), 'utf8')) as { created: string[] };
  for (const p of meta.created) rmSync(join(installDir, p), { force: true });
  if (existsSync(join(backup, 'files'))) cpSync(join(backup, 'files'), installDir, { recursive: true });
}

/** Undo the last applied update (manual rollback). */
export function rollbackUpdate(installDir: string, audit?: AuditLog, actor?: string): string | undefined {
  const dir = join(installDir, BACKUPS);
  if (!existsSync(dir)) return undefined;
  const last = readdirSync(dir)
    .map((n) => ({ n, t: Number(n.split('-').at(-1)) }))
    .sort((a, b) => b.t - a.t)[0];
  if (!last) return undefined;
  const backup = join(dir, last.n);
  const from = installedVersion(installDir);
  restore(installDir, backup);
  rmSync(backup, { recursive: true, force: true });
  const to = installedVersion(installDir);
  audit?.record({
    ...(actor ? { actor } : {}),
    action: 'update.rollback',
    target: installDir,
    outcome: 'ok',
    context: { from, to },
  });
  return to;
}
