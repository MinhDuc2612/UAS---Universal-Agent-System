/**
 * SG-014 — Security bug regression tests.
 *
 * One regression test per known bug (1–10). Bugs 1–6 were confirmed by test;
 * bugs 7–10 were found by reading and are verified here. These guard the
 * sandbox "escape-proof" guarantee, the permission engine's action/target
 * handling, and the memory vault's index rebuild.
 */
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { DockerSandbox, SeatbeltSandbox, Sandbox, minimalEnv } from '../../src/security/sandbox.js';
import { PermissionEngine } from '../../src/security/permissions.js';
import { MemoryVault } from '../../src/runtime/memory/vault.js';
import { createStorage, type StorageBackend } from '../../src/runtime/storage/index.js';

let base: string;

beforeEach(() => {
  // realpath: macOS tmpdir() is under the /var -> /private/var symlink (see bug 1).
  base = realpathSync(mkdtempSync(join(tmpdir(), 'uas-sg014-')));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

describe('SG-014 sandbox (SG-002)', () => {
  it('bug 1: root under a symlinked dir is canonical (legit files not rejected)', () => {
    const realRoot = join(base, 'real');
    mkdirSync(realRoot, { recursive: true });
    const linkRoot = join(base, 'link');
    symlinkSync(realRoot, linkRoot);

    const sandbox = new Sandbox({ root: linkRoot });
    writeFileSync(join(realRoot, 'f.txt'), 'data');

    // A legitimate file inside the (symlinked) root resolves to its real path
    // instead of being rejected because the root was not realpath'd.
    expect(sandbox.resolveExistingWithinRoot(join(linkRoot, 'f.txt'))).toBe(join(realRoot, 'f.txt'));
  });

  it('bug 2: a new file under a symlinked dir that points outside is rejected', () => {
    const realRoot = join(base, 'root');
    mkdirSync(realRoot, { recursive: true });
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    const link = join(realRoot, 'link');
    symlinkSync(outside, link);

    const sandbox = new Sandbox({ root: realRoot });
    // Textually inside the root, but the symlinked dir points outside.
    expect(() => sandbox.resolveWithinRoot(join(realRoot, 'link', 'newfile.txt'))).toThrow(/escapes sandbox root/);
  });

  it('bug 7: sandbox is escape-proof — symlinked dir outside is blocked for reads too', () => {
    const realRoot = join(base, 'root');
    mkdirSync(realRoot, { recursive: true });
    const outside = join(base, 'outside');
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(outside, 'secret.txt'), 'top secret');
    const link = join(realRoot, 'link');
    symlinkSync(outside, link);

    const sandbox = new Sandbox({ root: realRoot });
    // Existing file reached through the symlinked dir is rejected.
    expect(() => sandbox.resolveExistingWithinRoot(join(realRoot, 'link', 'secret.txt'))).toThrow(
      /escapes sandbox root/
    );
    // And a not-yet-existing path through it is rejected as well.
    expect(() => sandbox.resolveWithinRoot(join(realRoot, 'link', 'new.txt'))).toThrow(/escapes sandbox root/);
  });

  it('bug 8: seatbelt profile denies default and confines reads (no ~/.ssh)', () => {
    const profile = new SeatbeltSandbox().buildProfile(join(base, 'root'));
    // The permissive default is gone; the profile is deny-by-default.
    expect(profile).toContain('(deny default)');
    expect(profile).not.toContain('(allow default)');
    // No blanket read of the whole filesystem or the user home.
    expect(profile).not.toContain('(subpath "/")');
    expect(profile).not.toContain('subpath "/Users"');
    // Reads are scoped to the root plus known system paths.
    expect(profile).toContain('(allow file-read* (subpath "/usr")');
  });

  it('bug 9: sandbox env is minimal and secret-free (host env not spread)', () => {
    const env = minimalEnv({ FOO: 'bar' });
    // Only the PATH baseline and the caller's explicit vars are present — no
    // host environment (API keys, tokens, HOME, etc.) is forwarded.
    expect(Object.keys(env).sort()).toEqual(['FOO', 'PATH']);
    expect(env.FOO).toBe('bar');
    expect(env.PATH).toBeTruthy();
  });

  it('bug 10: DockerSandbox honors the env option via -e flags', () => {
    const docker = new DockerSandbox();
    const argv = docker.buildCommand('echo hi', { root: base, env: { FOO: 'bar' } });
    const eIdx = argv.indexOf('-e');
    expect(eIdx).toBeGreaterThan(0);
    expect(argv[eIdx + 1]).toBe('FOO=bar');
    // The command and image are still intact after the env flags.
    expect(argv).toContain('echo hi');
  });
});

describe('SG-014 permissions (SG-001)', () => {
  it('bug 3: an action-less op does not match an action-restricted allow rule', () => {
    const engine = new PermissionEngine([
      { name: 'allow-read-only', effect: 'allow', kind: 'file', actions: ['read'] },
    ]);
    // No action on the op → the action-restricted rule must not grant it.
    expect(engine.evaluate({ kind: 'file', target: '/a/b.txt' }).decision).toBe('deny');
    // With the matching action it is allowed.
    expect(engine.evaluate({ kind: 'file', target: '/a/b.txt', action: 'read' }).decision).toBe('allow');
  });

  it('bug 4: targets are normalized before glob matching (.. cannot smuggle a match)', () => {
    const engine = new PermissionEngine([
      { name: 'allow-src', effect: 'allow', kind: 'file', actions: ['read'], match: 'src/**' },
    ]);
    // `src/../../etc/passwd` normalizes to `etc/passwd` → must not match `src/**`.
    expect(engine.evaluate({ kind: 'file', target: 'src/../../etc/passwd', action: 'read' }).decision).toBe('deny');
    // A genuine path under src still matches.
    expect(engine.evaluate({ kind: 'file', target: 'src/lib/x.ts', action: 'read' }).decision).toBe('allow');
  });
});

describe('SG-014 memory vault index rebuild (RT-004)', () => {
  let dir: string;
  let storage: StorageBackend;
  let vault: MemoryVault;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'uas-sg014-vault-'));
    storage = createStorage({ backend: 'memory' });
    vault = new MemoryVault({
      rootDir: join(dir, 'vault'),
      storage,
      now: () => '2026-12-01T00:00:00.000Z',
      idFactory: () => 'mem_20261201_testid',
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('bug 5: rebuildIndex preserves superseded status (does not revive it)', () => {
    vault.save({ id: 'mem_old', title: 'Old', body: 'Use Postgres.' });
    vault.supersede('mem_old', { id: 'mem_new', title: 'New', body: 'Use SQLite.' });
    expect(vault.read('mem_old').status).toBe('superseded');

    vault.rebuildIndex();

    // The superseded memory stays superseded after a rebuild.
    expect(vault.read('mem_old').status).toBe('superseded');
    expect(vault.read('mem_old').supersededBy).toBe('mem_new');
    expect(vault.read('mem_new').status).toBe('active');
  });

  it('bug 6: rebuildIndex only clears vault keys, not the shared storage', () => {
    // A foreign subsystem (e.g. sessions) shares the same StorageBackend.
    storage.set('session/s1', { id: 's1', messages: [] });
    vault.save({ id: 'mem_keep', title: 'Keep', body: 'content' });

    vault.rebuildIndex();

    // Foreign data survives the rebuild.
    expect(storage.get('session/s1')).toEqual({ id: 's1', messages: [] });
    // Vault data is intact.
    expect(vault.read('mem_keep').status).toBe('active');
  });
});
