/**
 * UAS — Sandbox (SG-002).
 *
 * Executes shell commands inside an isolated boundary with file access scoped
 * to an allowed root. The design is **escape-proof by default**:
 *
 * - The default backend is `NullSandbox`, which is *unavailable* and refuses to
 *   run anything. A sandbox only executes commands when a real isolation
 *   backend (Docker or macOS seatbelt) is explicitly configured.
 * - The allowed root is **realpath'd** at construction, so a root that lives
 *   under a symlinked directory (e.g. macOS `TMPDIR`) cannot cause legitimate
 *   files to be rejected or escapes to go undetected.
 * - File scoping is enforced *before* delegation: any path that resolves
 *   outside the allowed root (including via `..` or a symlinked directory)
 *   is rejected. For not-yet-existing paths the deepest existing ancestor is
 *   realpath'd and must itself be within the root.
 * - Commands run with a **minimal, secret-free environment**: the full host
 *   environment (which may contain API keys and tokens) is never passed
 *   through — only a `PATH` baseline plus caller-provided vars.
 *
 * Backends are pluggable. The actual process spawning is isolated behind
 * `SandboxBackend.run` so the policy (scoping, escape detection, default-deny)
 * is fully testable without a Docker daemon or a macOS host.
 */
import { randomUUID } from 'node:crypto';
import { readdirSync, realpathSync, existsSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path';

/**
 * Build a minimal, secret-free environment for sandboxed commands. The full
 * host environment is deliberately NOT spread in, so API keys, tokens, and
 * other secrets never reach a sandboxed process. Only a `PATH` baseline and
 * the caller's explicit vars are provided.
 */
/** The docker CLI's own settings: which daemon and context it talks to. */
const DOCKER_CLI_ENV = [
  'HOME',
  'DOCKER_HOST',
  'DOCKER_CONFIG',
  'DOCKER_CONTEXT',
  'DOCKER_CERT_PATH',
  'DOCKER_TLS_VERIFY',
];

export function minimalEnv(extra?: Record<string, string>): Record<string, string> {
  return { PATH: process.env.PATH ?? '/usr/bin:/bin', ...(extra ?? {}) };
}

/** Result of a sandboxed command execution. */
export interface SandboxResult {
  stdout: string;
  stderr: string;
  exitCode: number;
}

export interface RunOptions {
  /** Working directory (must be within the allowed root). */
  cwd?: string;
  /** Environment variables to pass through. */
  env?: Record<string, string>;
  /** Timeout in milliseconds. */
  timeoutMs?: number;
  /** Abort (kill switch, cancelled run): the process is killed. */
  signal?: AbortSignal;
}

/** A pluggable isolation backend. */
export interface SandboxBackend {
  readonly name: string;
  /** True when the backend can actually isolate and run commands. */
  isAvailable(): boolean;
  /**
   * Run a command inside the isolation boundary. `root` is the allowed file
   * root; the backend MUST not expose files outside it.
   */
  run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult>;
}

/**
 * The default, escape-proof backend. It is never available, so `Sandbox.run`
 * refuses to execute. Use it (or no backend) to guarantee no command runs
 * unless real isolation is configured.
 */
export class NullSandbox implements SandboxBackend {
  readonly name = 'null';
  isAvailable(): boolean {
    return false;
  }
  async run(): Promise<SandboxResult> {
    throw new Error('Sandbox unavailable: no isolation backend configured (default-deny).');
  }
}

/**
 * Default container image, pinned by tag and digest: `latest` changes under
 * us, a digest cannot. Bump both together.
 */
export const DEFAULT_SANDBOX_IMAGE =
  'alpine:3.25@sha256:69447917796609cfd4bc55d0e4989e311549510ca3c5ee4eb768e25dce5f78bc';

/**
 * `.env` / `.env.*` hold secrets. The write tool asks before it changes one;
 * a shell command cannot ask, so a sandboxed command may never write them.
 */
const SECRET_FILE = /^\.env(\.[^/]*)?$/;

/** Existing secret files under `dir` (skips node_modules and .git). */
function existingSecretFiles(dir: string, depth = 4): string[] {
  // ponytail: depth 4 for Docker read-only mounts; seatbelt blocks any depth.
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
  return entries.flatMap((e) => {
    const path = join(dir, e.name);
    if (e.isFile() && SECRET_FILE.test(e.name)) return [path];
    if (e.isDirectory() && depth > 0 && e.name !== 'node_modules' && e.name !== '.git') {
      return existingSecretFiles(path, depth - 1);
    }
    return [];
  });
}

/**
 * Docker backend: runs the command in a disposable container with only the
 * allowed root bind-mounted. The command construction is exposed via
 * `buildCommand` for testing.
 */
export class DockerSandbox implements SandboxBackend {
  readonly name = 'docker';
  constructor(private readonly image: string = DEFAULT_SANDBOX_IMAGE) {}

  isAvailable(): boolean {
    // Availability is checked lazily by the caller; here we report the intent.
    return true;
  }

  /** Build the `docker run` argv for a command. Exposed for testing. */
  buildCommand(command: string, options: RunOptions & { root: string; name?: string }): string[] {
    const root = resolve(options.root);
    const cwd = options.cwd ? resolve(root, options.cwd) : root;
    const argv = [
      'run',
      ...(options.name !== undefined ? ['--name', options.name] : []),
      '--rm',
      '--init',
      '--network',
      'none',
      // No Linux capabilities, no setuid privilege gain, no fork bomb.
      '--cap-drop',
      'ALL',
      '--security-opt',
      'no-new-privileges',
      '--pids-limit',
      '256',
      '--memory',
      '512m',
      '--cpus',
      '1',
      '-v',
      `${root}:${root}:rw`,
    ];
    // Secret files stay read-only inside the writable root (see SECRET_FILE).
    for (const file of existingSecretFiles(root)) argv.push('-v', `${file}:${file}:ro`);
    argv.push('-w', cwd);
    // Explicit env vars are passed into the container as `-e` flags (bug 10:
    // the env option was previously ignored). The host environment is never
    // forwarded, so no API keys leak into the container.
    for (const [key, value] of Object.entries(options.env ?? {})) {
      argv.push('-e', `${key}=${value}`);
    }
    argv.push(this.image, 'sh', '-c', command);
    if (options.timeoutMs) {
      argv.splice(1, 0, '--stop-timeout', String(Math.ceil(options.timeoutMs / 1000)));
    }
    return argv;
  }

  async run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult> {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    // A known name, so a timed-out or aborted run can remove its container:
    // killing the docker CLI alone leaves the container running.
    const name = `uas-sandbox-${randomUUID()}`;
    const argv = this.buildCommand(command, { ...options, name });
    // Only the docker CLI's own settings (which daemon, which context); the
    // container environment is set via `-e` flags (minimal, secret-free).
    const env = minimalEnv(
      Object.fromEntries(DOCKER_CLI_ENV.flatMap((k) => (process.env[k] !== undefined ? [[k, process.env[k]!]] : [])))
    );
    try {
      const { stdout, stderr } = await execFileAsync('docker', argv, {
        env,
        timeout: options.timeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        maxBuffer: 10 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; code?: number | string; killed?: boolean };
      if (err.killed === true || err.code === 'ABORT_ERR') {
        await execFileAsync('docker', ['rm', '-f', name], { env, timeout: 30_000 }).catch(() => undefined);
      }
      return {
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? String(error),
        exitCode: typeof err.code === 'number' ? err.code : 1,
      };
    }
  }
}

/**
 * macOS seatbelt backend: runs the command under `sandbox-exec` with a profile
 * that confines file writes to the allowed root. The profile construction is
 * exposed via `buildProfile` for testing.
 */
export class SeatbeltSandbox implements SandboxBackend {
  readonly name = 'seatbelt';

  isAvailable(): boolean {
    return process.platform === 'darwin';
  }

  /**
   * Build a seatbelt profile string confining file access to `root`.
   * Default is **deny**; reads and writes are allowed only under the root
   * plus a small set of essential system paths (binaries, dynamic libraries,
   * system configuration). This prevents reading arbitrary host files such as
   * `~/.ssh` (bug 8), which the previous `(allow default)` profile permitted.
   *
   * Checked by really running commands on macOS (tests/unit/sandbox.test.ts):
   * - `/` itself must be readable or every process aborts at start (exit 134);
   * - `system-fsctl` has no `*` form — `system-fsctl*` made sandbox-exec
   *   reject the whole profile, so no command ever ran;
   * - only the `/private/var` parts tools need are readable, not
   *   `/private/var/folders` (every app's temp files and caches);
   * - `/opt` (Homebrew) and Xcode are read-only tool locations;
   * - the clipboard service is blocked.
   */
  buildProfile(root: string): string {
    const safe = (p: string) => p.replace(/\\/g, '\\\\').replace(/"/g, '\\"');
    const systemPaths = [
      '/usr',
      '/bin',
      '/sbin',
      '/System',
      '/Library',
      '/dev',
      '/private/etc',
      '/private/var/select',
      '/private/var/db/timezone',
      '/opt',
      '/Applications/Xcode.app',
    ];
    const readAllows = [root, ...systemPaths].map(
      (p) => `(allow file-read* (subpath "${safe(p)}") (literal "${safe(p)}"))`
    );
    const writeAllows = [root, '/dev/null', '/dev/tty', '/dev/zero'].map(
      (p) => `(allow file-write* (subpath "${safe(p)}") (literal "${safe(p)}"))`
    );
    // Later rules win: no writing `.env` / `.env.*` anywhere under the root.
    const rootRe = root.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const secretDeny = `(deny file-write* (regex #"^${rootRe}/(.*/)?\\.env(\\.[^/]*)?$"))`;
    return [
      '(version 1)',
      '(deny default)',
      '(allow process-exec*)',
      '(allow process-fork)',
      '(allow signal (target self))',
      '(allow sysctl-read)',
      '(allow system-fsctl)',
      '(allow system-socket)',
      '(allow mach-lookup)',
      '(deny mach-lookup (global-name "com.apple.pasteboard.1"))',
      '(allow file-read* (literal "/"))',
      '(allow pseudo-tty)',
      '(allow file-ioctl (literal "/dev/null"))',
      ...readAllows,
      ...writeAllows,
      secretDeny,
      '(deny network*)',
    ].join('\n');
  }

  async run(command: string, options: RunOptions & { root: string }): Promise<SandboxResult> {
    const { execFile } = await import('node:child_process');
    const { promisify } = await import('node:util');
    const execFileAsync = promisify(execFile);
    const profile = this.buildProfile(resolve(options.root));
    const cwd = options.cwd ? resolve(options.root, options.cwd) : resolve(options.root);
    try {
      const { stdout, stderr } = await execFileAsync('sandbox-exec', ['-p', profile, 'sh', '-c', command], {
        cwd,
        // Minimal, secret-free environment (bug 9): the full host env — which
        // may contain API keys — is never passed to the sandboxed command.
        env: minimalEnv(options.env),
        timeout: options.timeoutMs,
        ...(options.signal !== undefined ? { signal: options.signal } : {}),
        maxBuffer: 10 * 1024 * 1024,
      });
      return { stdout, stderr, exitCode: 0 };
    } catch (error) {
      const err = error as { stdout?: string; stderr?: string; code?: number };
      return {
        stdout: err.stdout ?? '',
        stderr: err.stderr ?? String(error),
        exitCode: typeof err.code === 'number' ? err.code : 1,
      };
    }
  }
}

export interface SandboxOptions {
  /** Isolation backend. Defaults to `NullSandbox` (escape-proof). */
  backend?: SandboxBackend;
  /** The allowed file root. All file access is confined to this directory. */
  root: string;
  /** SE-011 strict mode: cap every command at this many ms. */
  maxTimeoutMs?: number;
  /** SE-011 strict mode: pass no extra environment variables. */
  noEnv?: boolean;
}

/**
 * The sandbox facade. Enforces file scoping and delegates to the configured
 * isolation backend. With the default `NullSandbox`, `run` always refuses.
 */
export class Sandbox {
  private readonly backend: SandboxBackend;
  private readonly root: string;
  private readonly maxTimeoutMs: number | undefined;
  private readonly noEnv: boolean;

  constructor(options: SandboxOptions) {
    this.backend = options.backend ?? new NullSandbox();
    this.maxTimeoutMs = options.maxTimeoutMs;
    this.noEnv = options.noEnv ?? false;
    // Realpath the root so a root that lives under a symlinked directory (e.g.
    // macOS `TMPDIR`) is canonical. Every escape check below compares against
    // this real root, so both false rejections and symlink escapes are caught
    // (bug 1).
    this.root = this.canonicalRoot(options.root);
  }

  private canonicalRoot(root: string): string {
    const resolved = resolve(root);
    try {
      return realpathSync(resolved);
    } catch {
      // The root may not exist yet; fall back to the resolved (unrealpath'd)
      // path. Escape checks remain valid because the root is then its own
      // canonical form.
      return resolved;
    }
  }

  get backendName(): string {
    return this.backend.name;
  }

  isAvailable(): boolean {
    return this.backend.isAvailable();
  }

  /**
   * Resolve a path and ensure it stays within the allowed root. Rejects paths
   * that escape via `..` or that do not exist (for existing-target checks).
   * Returns the resolved absolute path.
   */
  resolveWithinRoot(path: string): string {
    const candidate = isAbsolute(path) ? path : resolve(this.root, path);
    const resolved = resolve(candidate);
    // Authoritative check: follow symlinks up to the deepest existing ancestor
    // and ensure its real location is within the (realpath'd) root. This single
    // check catches `..` escapes, a symlinked directory inside the root that
    // points outside it (bug 2), and a root reached via a symlinked directory
    // (bug 1) — without the false rejections a pure textual prefix check would
    // cause for paths expressed through a symlink alias of the root.
    const realAncestor = this.realpathDeepestAncestor(resolved);
    if (realAncestor !== this.root && !realAncestor.startsWith(this.root + sep)) {
      throw new Error(`Path escapes sandbox root: ${path}`);
    }
    return resolved;
  }

  /**
   * Follow symlinks up to the deepest existing ancestor of `path` and return
   * its real (canonical) location. If `path` itself exists this is
   * `realpath(path)`; otherwise the existing ancestor is realpath'd and the
   * remaining (not-yet-existing) segments are re-appended.
   */
  private realpathDeepestAncestor(path: string): string {
    let dir = path;
    const trailing: string[] = [];
    while (!existsSync(dir)) {
      const parent = dirname(dir);
      if (parent === dir) break; // reached the filesystem root
      trailing.unshift(basename(dir));
      dir = parent;
    }
    let real: string;
    try {
      real = realpathSync(dir);
    } catch {
      real = dir;
    }
    return trailing.length > 0 ? join(real, ...trailing) : real;
  }

  /**
   * Resolve an existing path, verifying it stays within the allowed root
   * (including via symlinks — see {@link resolveWithinRoot}), and return its
   * canonical real location.
   */
  resolveExistingWithinRoot(path: string): string {
    const resolved = this.resolveWithinRoot(path);
    if (!existsSync(resolved)) {
      throw new Error(`Path does not exist: ${path}`);
    }
    try {
      return realpathSync(resolved);
    } catch {
      throw new Error(`Cannot resolve real path: ${path}`);
    }
  }

  /**
   * Run a command inside the isolation boundary. Refuses if the backend is not
   * available (escape-proof default).
   */
  async run(command: string, options: RunOptions = {}): Promise<SandboxResult> {
    if (!this.backend.isAvailable()) {
      throw new Error(`Sandbox backend "${this.backend.name}" is not available; refusing to run (default-deny).`);
    }
    if (options.cwd) {
      this.resolveWithinRoot(options.cwd);
    }
    const { env, timeoutMs, ...rest } = options;
    const cap = this.maxTimeoutMs;
    const limit = cap !== undefined ? Math.min(timeoutMs ?? cap, cap) : timeoutMs;
    return this.backend.run(command, {
      ...rest,
      ...(limit !== undefined ? { timeoutMs: limit } : {}),
      ...(env !== undefined && !this.noEnv ? { env } : {}),
      root: this.root,
    });
  }
}
