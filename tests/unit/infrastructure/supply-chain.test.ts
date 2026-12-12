/**
 * UAS — Supply-chain checks (IF-010, simple half). Job 5 for the local model
 * (see `memory.md`).
 *
 * CI already runs gitleaks, `npm audit` and `npm ci` (which fails when the
 * lockfile does not match package.json). This test adds what is missing:
 *   - every dependency is pinned to one exact version, the one in the lockfile;
 *   - `npm install <pkg>` keeps pinning (`save-exact=true` in `.npmrc`);
 *   - every GitHub Action is pinned to a full commit SHA, not a moving tag,
 *     in our own workflows and in the CI template `uas ops init ci-github` writes.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

const ROOT = join(import.meta.dirname, '..', '..', '..');
const EXACT = /^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/;

interface Manifest {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
}
interface Lockfile {
  packages: Record<string, { version?: string }>;
}

const readJson = <T>(path: string): T => JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as T;
const lock = readJson<Lockfile>('package-lock.json');

/** Every [name, version] a manifest asks for. */
function wanted(path: string): [string, string][] {
  const m = readJson<Manifest>(path);
  return Object.entries({ ...m.dependencies, ...m.devDependencies });
}

/** The version npm installed for `name`: a workspace's own copy first, then the hoisted one. */
function installed(workspace: string, name: string): string | undefined {
  const own = workspace === '' ? undefined : lock.packages[`${workspace}/node_modules/${name}`]?.version;
  return own ?? lock.packages[`node_modules/${name}`]?.version;
}

describe('IF-010: pinned dependencies', () => {
  for (const [file, workspace] of [
    ['package.json', ''],
    ['dashboard/package.json', 'dashboard'],
  ] as const) {
    it(`${file}: every version is exact`, () => {
      const loose = wanted(file).filter(([, v]) => !EXACT.test(v));
      expect(loose, `not exact: ${loose.map(([n, v]) => `${n}@${v}`).join(', ')}`).toEqual([]);
    });

    it(`${file}: every version is the one in package-lock.json`, () => {
      const off = wanted(file).filter(([n, v]) => installed(workspace, n) !== v);
      expect(off, off.map(([n, v]) => `${n}: wants ${v}, lockfile has ${installed(workspace, n)}`).join('; ')).toEqual(
        []
      );
    });
  }

  it('.npmrc keeps new installs exact', () => {
    expect(readFileSync(join(ROOT, '.npmrc'), 'utf8')).toMatch(/^save-exact=true$/m);
  });
});

describe('IF-010: pinned GitHub Actions', () => {
  const dir = join(ROOT, '.github', 'workflows');
  const sources = [
    ...readdirSync(dir)
      .filter((f) => /\.ya?ml$/.test(f))
      .map((f) => join('.github', 'workflows', f)),
    join('src', 'infrastructure', 'ops.ts'), // the CI template `uas ops init ci-github` writes
  ];

  for (const file of sources) {
    it(`${file}: every "uses:" is pinned to a 40-character commit SHA`, () => {
      const text = readFileSync(join(ROOT, file), 'utf8');
      const uses = [...text.matchAll(/^\s*-?\s*uses:\s*(\S+)/gm)].map((m) => m[1] ?? '');
      expect(uses.length).toBeGreaterThan(0);
      const loose = uses.filter((u) => !/^[\w.-]+\/[\w./-]+@[0-9a-f]{40}$/.test(u));
      expect(loose, `not pinned: ${loose.join(', ')}`).toEqual([]);
    });
  }
});
