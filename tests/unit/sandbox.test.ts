import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
  symlinkSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, beforeEach, afterEach } from 'vitest';
import {
  Sandbox,
  NullSandbox,
  DockerSandbox,
  SeatbeltSandbox,
  DEFAULT_SANDBOX_IMAGE,
} from '../../src/security/sandbox.js';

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

  it('DockerSandbox pins its default image and mounts secret files read-only', () => {
    writeFileSync(join(root, '.env'), 'KEY=1');
    const argv = new DockerSandbox().buildCommand('echo hi', { root });
    expect(argv).toContain(DEFAULT_SANDBOX_IMAGE);
    expect(DEFAULT_SANDBOX_IMAGE).toMatch(/^alpine:[\d.]+@sha256:[0-9a-f]{64}$/);
    expect(argv).toContain(`${root}/.env:${root}/.env:ro`);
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

  it('DockerSandbox removes its container when the run is aborted', async () => {
    // Fake docker CLI: logs its args; `run` hangs like a long container.
    const bin = join(root, 'bin');
    const log = join(root, 'docker.log');
    mkdirSync(bin);
    writeFileSync(join(bin, 'docker'), `#!/bin/sh\necho "$@" >> '${log}'\n[ "$1" = run ] && exec sleep 30\nexit 0\n`);
    chmodSync(join(bin, 'docker'), 0o755);
    const path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ''}`;
    try {
      const abort = new AbortController();
      const started = setInterval(() => existsSync(log) && (clearInterval(started), abort.abort()), 20);
      const result = await new DockerSandbox('img').run('sleep 30', { root, signal: abort.signal });
      expect(result.exitCode).not.toBe(0);
      const [run, rm] = readFileSync(log, 'utf8').trim().split('\n');
      const name = /--name (uas-sandbox-[0-9a-f-]+)/.exec(run!)?.[1];
      expect(name).toBeDefined();
      expect(rm).toBe(`rm -f ${name}`);
    } finally {
      process.env.PATH = path;
    }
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
      // Secret files: no write, no new one, at any depth.
      writeFileSync(join(root, '.env'), 'KEY=1');
      expect((await sandbox.run('echo KEY=2 > .env')).exitCode).not.toBe(0);
      expect(readFileSync(join(root, '.env'), 'utf8')).toBe('KEY=1');
      expect((await sandbox.run('mkdir -p sub && echo x > sub/.env.local')).exitCode).not.toBe(0);
      expect((await sandbox.run('echo fine > sub/env.txt')).exitCode).toBe(0);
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
