import { mkdtempSync, realpathSync, rmSync, writeFileSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import { Sandbox, NullSandbox, DockerSandbox, SeatbeltSandbox } from '../../src/security/sandbox.js';

let root: string;

beforeEach(() => {
  // realpath: macOS tmpdir() is under the /var -> /private/var symlink, and the
  // sandbox canonicalizes its root, so expected paths must be canonical too.
  root = realpathSync(mkdtempSync(join(tmpdir(), 'uas-sandbox-')));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('sandbox (SG-002)', () => {
  it('default backend is escape-proof: run refuses without isolation', async () => {
    const sandbox = new Sandbox({ root });
    expect(sandbox.backendName).toBe('null');
    expect(sandbox.isAvailable()).toBe(false);
    await expect(sandbox.run('echo hi')).rejects.toThrow(/default-deny/);
  });

  it('NullSandbox is never available', () => {
    expect(new NullSandbox().isAvailable()).toBe(false);
  });

  it('resolveWithinRoot rejects paths that escape the root', () => {
    const sandbox = new Sandbox({ root });
    expect(sandbox.resolveWithinRoot('a/b.txt')).toBe(join(root, 'a/b.txt'));
    expect(sandbox.resolveWithinRoot(join(root, 'x.txt'))).toBe(join(root, 'x.txt'));
    expect(() => sandbox.resolveWithinRoot('../outside.txt')).toThrow(/escapes sandbox root/);
    expect(() => sandbox.resolveWithinRoot('/etc/passwd')).toThrow(/escapes sandbox root/);
    // `..` that resolves back inside is allowed.
    expect(sandbox.resolveWithinRoot('a/../inside.txt')).toBe(join(root, 'inside.txt'));
    // `..` that nets above the root is rejected.
    expect(() => sandbox.resolveWithinRoot('a/../../inside.txt')).toThrow(/escapes sandbox root/);
  });

  it('resolveExistingWithinRoot rejects symlink escapes', () => {
    const sandbox = new Sandbox({ root });
    const inside = join(root, 'real.txt');
    writeFileSync(inside, 'data');
    expect(sandbox.resolveExistingWithinRoot('real.txt')).toBe(inside);

    const outside = join(root, '..', 'outside-target.txt');
    writeFileSync(outside, 'secret');
    const link = join(root, 'link.txt');
    symlinkSync(outside, link);
    expect(() => sandbox.resolveExistingWithinRoot('link.txt')).toThrow(/escapes sandbox root/);
  });

  it('DockerSandbox builds an isolated command (network none, root bind)', () => {
    const docker = new DockerSandbox('alpine:latest');
    const argv = docker.buildCommand('echo hi', { root });
    // buildCommand returns the argv after the `docker` binary (run() passes the
    // binary separately to execFile).
    expect(argv[0]).toBe('run');
    expect(argv).toContain('--network');
    expect(argv).toContain('none');
    expect(argv).toContain('-v');
    expect(argv).toContain(`${root}:${root}:rw`);
    expect(argv.join(' ')).toContain('--cap-drop ALL --security-opt no-new-privileges --pids-limit 256');
    expect(argv[argv.length - 1]).toBe('echo hi');
  });

  it('SeatbeltSandbox builds a confining profile (darwin only)', () => {
    const seatbelt = new SeatbeltSandbox();
    expect(seatbelt.isAvailable()).toBe(process.platform === 'darwin');
    const profile = seatbelt.buildProfile(root);
    // Deny-by-default; reads/writes confined to the root (+ system paths).
    expect(profile).toContain('(deny default)');
    expect(profile).toContain(`(allow file-write* (subpath "${root}") (literal "${root}"))`);
    expect(profile).toContain('(deny network*)');
  });

  // Runs the real profile: text checks alone missed a profile sandbox-exec rejected.
  it.runIf(process.platform === 'darwin')('SeatbeltSandbox really runs commands and blocks host files', async () => {
    writeFileSync(join(root, 'in.txt'), 'inside');
    const outside = realpathSync(mkdtempSync(join(tmpdir(), 'uas-outside-')));
    writeFileSync(join(outside, 'secret.txt'), 'outside');
    try {
      const sandbox = new Sandbox({ root, backend: new SeatbeltSandbox() });
      const ok = await sandbox.run('cat in.txt && echo made > out.txt && cat out.txt');
      expect(ok).toMatchObject({ exitCode: 0, stdout: 'insidemade\n' });
      expect((await sandbox.run(`cat ${outside}/secret.txt`)).exitCode).not.toBe(0);
      expect((await sandbox.run(`echo x > ${outside}/w.txt`)).exitCode).not.toBe(0);
      expect((await sandbox.run('/usr/bin/pbpaste')).exitCode).not.toBe(0);
    } finally {
      rmSync(outside, { recursive: true, force: true });
    }
  });

  it('a real backend can run when available (Docker path, mocked by availability)', async () => {
    // With a backend that reports available, run() delegates (we don't assert
    // real execution here; isolation is covered by the command/profile tests).
    const sandbox = new Sandbox({ root, backend: new DockerSandbox() });
    expect(sandbox.isAvailable()).toBe(true);
  });
});
