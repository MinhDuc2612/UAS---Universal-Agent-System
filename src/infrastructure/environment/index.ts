/**
 * UAS — Environment management (IF-006): reproducible, isolated, snapshots.
 *
 * A snapshot records the runtime (Node version, OS, CPU), the package
 * manager, the dependency list, and SHA-256 of the manifest + lockfile, and
 * keeps copies of both files: `.uas/environments/<name>/`. Restore puts the
 * files back and runs the frozen install for that manager (npm ci, pnpm
 * --frozen-lockfile, yarn --frozen-lockfile, uv sync --frozen, or pip into
 * a project-local .venv), so dependencies stay inside the project. Then it
 * re-checks the hashes. Env var names are recorded, never their values.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sha256 } from '../../security/signature.js';

export type PackageManager = 'npm' | 'pnpm' | 'yarn' | 'uv' | 'pip' | 'none';

export interface EnvSnapshot {
  readonly format: 1;
  readonly name: string;
  readonly createdAt: string;
  readonly runtime: { readonly node: string; readonly platform: string; readonly arch: string };
  readonly packageManager: PackageManager;
  readonly manifest?: { readonly path: string; readonly sha256: string };
  readonly lockfile?: { readonly path: string; readonly sha256: string };
  readonly dependencies: Readonly<Record<string, string>>;
  readonly envKeys: readonly string[];
}

const MANAGERS: readonly [lock: string, manifest: string, pm: PackageManager][] = [
  ['package-lock.json', 'package.json', 'npm'],
  ['pnpm-lock.yaml', 'package.json', 'pnpm'],
  ['yarn.lock', 'package.json', 'yarn'],
  ['uv.lock', 'pyproject.toml', 'uv'],
  ['requirements.txt', 'requirements.txt', 'pip'],
];

const INSTALL: Record<PackageManager, string | undefined> = {
  npm: 'npm ci',
  pnpm: 'pnpm install --frozen-lockfile',
  yarn: 'yarn install --frozen-lockfile',
  uv: 'uv sync --frozen',
  pip: 'python3 -m venv .venv && .venv/bin/pip install -r requirements.txt',
  none: undefined,
};

const NAME = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const envDir = (cwd: string, name: string): string => join(cwd, '.uas', 'environments', name);

function dependencies(cwd: string, pm: PackageManager): Record<string, string> {
  if (pm === 'pip') {
    const lines = readFileSync(join(cwd, 'requirements.txt'), 'utf8').split('\n');
    return Object.fromEntries(
      lines
        .map((l) => l.trim())
        .filter((l) => l !== '' && !l.startsWith('#'))
        .map((l) => {
          const [n, v] = l.split(/==|>=|<=|~=/);
          return [n!.trim(), (v ?? '*').trim()];
        })
    );
  }
  const pkg = join(cwd, 'package.json');
  if (!existsSync(pkg)) return {};
  const j = JSON.parse(readFileSync(pkg, 'utf8')) as Record<string, Record<string, string> | undefined>;
  return { ...j['dependencies'], ...j['devDependencies'] };
}

/** Describe the project's environment as it is now. */
export function captureEnvironment(cwd: string, name = 'current'): EnvSnapshot {
  const found = MANAGERS.find(([lock]) => existsSync(join(cwd, lock)));
  const pm: PackageManager = found?.[2] ?? (existsSync(join(cwd, 'package.json')) ? 'npm' : 'none');
  const file = (p: string) =>
    existsSync(join(cwd, p)) ? { path: p, sha256: sha256(readFileSync(join(cwd, p))) } : undefined;
  const manifest = found ? file(found[1]) : file('package.json');
  const lockfile = found ? file(found[0]) : undefined;
  return {
    format: 1,
    name,
    createdAt: new Date().toISOString(),
    runtime: { node: process.version, platform: process.platform, arch: process.arch },
    packageManager: pm,
    ...(manifest ? { manifest } : {}),
    ...(lockfile ? { lockfile } : {}),
    dependencies: pm === 'none' || pm === 'uv' ? {} : dependencies(cwd, pm),
    envKeys: Object.keys(process.env)
      .filter((k) => /^(UAS_|NODE_ENV$|PATH$|LANG$)/.test(k))
      .sort(),
  };
}

/** Save a named snapshot with copies of the manifest and lockfile. */
export function snapshotEnvironment(cwd: string, name: string): EnvSnapshot {
  if (!NAME.test(name)) throw new Error(`bad environment name "${name}"`);
  const snap = captureEnvironment(cwd, name);
  const dir = envDir(cwd, name);
  mkdirSync(join(dir, 'files'), { recursive: true });
  for (const f of [snap.manifest, snap.lockfile]) if (f) copyFileSync(join(cwd, f.path), join(dir, 'files', f.path));
  writeFileSync(join(dir, 'snapshot.json'), `${JSON.stringify(snap, null, 2)}\n`);
  return snap;
}

export function loadEnvironment(cwd: string, name: string): EnvSnapshot | undefined {
  const p = join(envDir(cwd, name), 'snapshot.json');
  return NAME.test(name) && existsSync(p) ? (JSON.parse(readFileSync(p, 'utf8')) as EnvSnapshot) : undefined;
}

export function listEnvironments(cwd: string): EnvSnapshot[] {
  const dir = join(cwd, '.uas', 'environments');
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .map((n) => loadEnvironment(cwd, n))
    .filter((s): s is EnvSnapshot => s !== undefined);
}

/** What differs between a snapshot and now (empty = reproduced). */
export function diffEnvironment(want: EnvSnapshot, have: EnvSnapshot): string[] {
  const out: string[] = [];
  const major = (v: string): string => v.replace(/^v/, '').split('.')[0]!;
  if (major(want.runtime.node) !== major(have.runtime.node))
    out.push(`node ${have.runtime.node}, want ${want.runtime.node}`);
  if (want.runtime.platform !== have.runtime.platform)
    out.push(`platform ${have.runtime.platform}, want ${want.runtime.platform}`);
  if (want.runtime.arch !== have.runtime.arch) out.push(`arch ${have.runtime.arch}, want ${want.runtime.arch}`);
  if (want.packageManager !== have.packageManager)
    out.push(`package manager ${have.packageManager}, want ${want.packageManager}`);
  if (want.lockfile?.sha256 !== have.lockfile?.sha256) out.push(`lockfile ${want.lockfile?.path ?? '(none)'} changed`);
  if (want.manifest?.sha256 !== have.manifest?.sha256) out.push(`manifest ${want.manifest?.path ?? '(none)'} changed`);
  for (const [dep, v] of Object.entries(want.dependencies)) {
    if (!(dep in have.dependencies)) out.push(`missing ${dep}@${v}`);
    else if (have.dependencies[dep] !== v) out.push(`${dep} ${have.dependencies[dep]}, want ${v}`);
  }
  for (const dep of Object.keys(have.dependencies)) if (!(dep in want.dependencies)) out.push(`extra ${dep}`);
  return out;
}

export type CommandRunner = (command: string) => Promise<{ ok: boolean; output: string }>;

/** Put the snapshot's manifest + lockfile back and run the frozen install. */
export async function restoreEnvironment(
  cwd: string,
  name: string,
  run: CommandRunner
): Promise<{ ok: boolean; drift: string[]; output: string }> {
  const snap = loadEnvironment(cwd, name);
  if (!snap) throw new Error(`no environment snapshot "${name}"`);
  for (const f of [snap.manifest, snap.lockfile]) {
    if (f) copyFileSync(join(envDir(cwd, name), 'files', f.path), join(cwd, f.path));
  }
  const cmd = INSTALL[snap.packageManager];
  const r = cmd ? await run(cmd) : { ok: true, output: 'nothing to install' };
  const drift = diffEnvironment(snap, captureEnvironment(cwd));
  return { ok: r.ok && drift.length === 0, drift, output: r.output };
}
