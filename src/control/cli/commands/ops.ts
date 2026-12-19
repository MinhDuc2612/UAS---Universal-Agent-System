/**
 * UAS — operations commands.
 *
 *   uas worker --server <url> [--name n] [--capacity n] [--labels a,b]   remote worker (IF-005; token: $UAS_API_KEY)
 *   uas env snapshot <name> | list | diff <name> | restore <name>         environments (IF-006)
 *   uas ops init <docker|ci-github|ci-gitlab> [--force]                    deployment + CI templates (IF-007)
 *   uas ops migrate                                                        storage schema migrations (IF-007)
 *   uas ops load-test --url <url> [--requests 100] [--concurrency 10] [--max-error-rate 0.01] [--allow-remote]   load test (IF-010)
 *   uas update apply <file|dir> [--install-dir d]                          signed offline update (IF-012)
 *   uas update build <dir> --version x.y.z --key <private.pem> [--out f]   make one (release side)
 *   uas update rollback [--install-dir d]
 */
import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { runWorker } from '../../../infrastructure/distributed/index.js';
import {
  captureEnvironment,
  diffEnvironment,
  listEnvironments,
  loadEnvironment,
  restoreEnvironment,
  snapshotEnvironment,
} from '../../../infrastructure/environment/index.js';
import { isTemplateKind, TEMPLATES, writeTemplate } from '../../../infrastructure/ops.js';
import { runLoad } from '../../../infrastructure/load-test.js';
import { applyUpdate, buildUpdate, findUpdates, rollbackUpdate } from '../../../infrastructure/updates.js';
import { resolveHomeDir } from '../../../runtime/factory.js';
import { MIGRATIONS, SqliteBackend } from '../../../runtime/storage/index.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const actorName = (): string => process.env.USER ?? process.env.USERNAME ?? 'cli';

export const workerCommand: Command = {
  name: 'worker',
  description: 'run tasks for a UAS server (remote worker)',
  usage: 'uas worker --server <url> [--name <n>] [--capacity <n>] [--labels a,b]   (token: $UAS_API_KEY)',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const url = flagString(args, 'server');
    const token = process.env.UAS_API_KEY;
    if (url === undefined || token === undefined) {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx);
    const stop = new AbortController();
    process.once('SIGINT', () => stop.abort());
    process.once('SIGTERM', () => stop.abort());
    try {
      await runWorker({
        url,
        token,
        runtime,
        name: flagString(args, 'name') ?? `${actorName()}@${process.pid}`,
        capacity: Number(flagString(args, 'capacity') ?? '1'),
        labels: flagString(args, 'labels')?.split(',') ?? [],
        signal: stop.signal,
        log: ctx.out,
      });
      return 0;
    } catch (err) {
      ctx.err(String(err));
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const envCommand: Command = {
  name: 'env',
  description: 'snapshot / compare / restore the project environment',
  usage: 'uas env snapshot <name> | list | diff <name> | restore <name>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub = 'list', name] = args.positionals;
    if (sub === 'list') {
      for (const s of listEnvironments(ctx.cwd)) {
        ctx.out(
          `${s.name}  ${s.createdAt}  node ${s.runtime.node}  ${s.packageManager}  ${Object.keys(s.dependencies).length} deps`
        );
      }
      return 0;
    }
    if (name === undefined) {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    if (sub === 'snapshot') {
      const s = snapshotEnvironment(ctx.cwd, name);
      ctx.out(
        `Saved "${name}": node ${s.runtime.node}, ${s.packageManager}, lockfile ${s.lockfile?.path ?? '(none)'}.`
      );
      return 0;
    }
    const snap = loadEnvironment(ctx.cwd, name);
    if (!snap) {
      ctx.err(`No environment "${name}".`);
      return 1;
    }
    if (sub === 'diff') {
      const drift = diffEnvironment(snap, captureEnvironment(ctx.cwd));
      for (const d of drift) ctx.out(d);
      ctx.out(drift.length === 0 ? 'Matches the snapshot.' : `${drift.length} differences.`);
      return drift.length === 0 ? 0 : 1;
    }
    const { runtime, close } = runtimeFor(ctx);
    try {
      // The install runs through the bash tool: policy + sandbox apply.
      const r = await restoreEnvironment(ctx.cwd, name, async (command) => {
        const res = await runtime.executor.execute('bash', { command, timeoutMs: 600_000 });
        return { ok: res.ok, output: res.output || (res.error ?? '') };
      });
      for (const d of r.drift) ctx.out(`drift: ${d}`);
      ctx.out(r.ok ? `Restored "${name}".` : `Restore incomplete.\n${r.output.slice(-2000)}`);
      return r.ok ? 0 : 1;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const opsCommand: Command = {
  name: 'ops',
  description: 'deployment + CI templates; storage migrations',
  usage: `uas ops init <${Object.keys(TEMPLATES).join('|')}> [--force] | migrate | load-test --url <url> [--requests 100] [--concurrency 10] [--max-error-rate 0.01] [--allow-remote]`,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, kind] = args.positionals;
    if (sub === 'migrate') {
      const path = ctx.config.storage.path ?? join(resolveHomeDir(ctx.config), 'uas.sqlite');
      const db = new SqliteBackend(resolve(path));
      db.init(); // applies pending migrations
      ctx.out(`Storage ${path}: schema v${db.schemaVersion()} (latest v${MIGRATIONS.length}).`);
      db.close();
      return 0;
    }
    if (sub === 'load-test') {
      const url = flagString(args, 'url');
      if (url === undefined) {
        ctx.err(`usage: ${this.usage}`);
        return 2;
      }
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        ctx.err(`usage: ${this.usage}`);
        return 2;
      }
      const host = parsed.hostname;
      if (host !== '127.0.0.1' && host !== 'localhost' && host !== '[::1]' && !flagBool(args, 'allow-remote')) {
        ctx.err(`load-test is for your own server: ${url} is not on this computer. Add --allow-remote if it is yours.`);
        return 2;
      }
      const requests = Number(flagString(args, 'requests') ?? 100);
      const concurrency = Number(flagString(args, 'concurrency') ?? 10);
      const maxErrorRate = Number(flagString(args, 'max-error-rate') ?? 0.01);
      // NaN would never be exceeded, so a typo would make the gate always pass.
      if (!(maxErrorRate >= 0 && maxErrorRate <= 1)) {
        ctx.err('--max-error-rate must be a number from 0 to 1');
        return 2;
      }
      let result: Awaited<ReturnType<typeof runLoad>>;
      try {
        result = await runLoad({ url, requests, concurrency });
      } catch (err) {
        if (err instanceof RangeError) {
          ctx.err(err.message);
          return 2;
        }
        throw err;
      }
      ctx.out(
        `${result.requests} requests · ${result.ok} ok · ${result.errors} errors (${(result.errorRate * 100).toFixed(1)}%) · p50 ${result.p50Ms.toFixed(0)} ms · p95 ${result.p95Ms.toFixed(0)} ms · max ${result.maxMs.toFixed(0)} ms`
      );
      return result.errorRate > maxErrorRate ? 1 : 0;
    }
    if (sub !== 'init' || kind === undefined || !isTemplateKind(kind)) {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    try {
      ctx.out(`Wrote ${writeTemplate(ctx.cwd, kind, flagBool(args, 'force'))}`);
      return 0;
    } catch (err) {
      ctx.err((err as Error).message);
      return 1;
    }
  },
};

/** The UAS install root: the nearest folder above this file with UAS's package.json. */
function defaultInstallDir(): string {
  let dir = dirname(fileURLToPath(import.meta.url));
  for (;;) {
    const pkg = join(dir, 'package.json');
    if (existsSync(pkg) && (JSON.parse(readFileSync(pkg, 'utf8')) as { name?: string }).name === 'uas') return dir;
    const up = dirname(dir);
    if (up === dir) return process.cwd();
    dir = up;
  }
}

export const updateCommand: Command = {
  name: 'update',
  description: 'signed offline updates: apply / build / rollback',
  usage:
    'uas update apply <file.uasupdate|dir> [--install-dir d] | build <dir> --version x.y.z --key <private.pem> [--out f] | rollback',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, target] = args.positionals;
    const installDir = resolve(flagString(args, 'install-dir') ?? defaultInstallDir());
    const { runtime, close } = runtimeFor(ctx);
    try {
      if (sub === 'build' && target !== undefined) {
        const version = flagString(args, 'version');
        const key = flagString(args, 'key');
        if (version === undefined || key === undefined) throw new Error(`usage: ${this.usage}`);
        const out = flagString(args, 'out') ?? `uas-${version}.uasupdate`;
        writeFileSync(out, JSON.stringify(buildUpdate(resolve(target), version, readFileSync(key, 'utf8'))));
        ctx.out(`Wrote ${out}`);
        return 0;
      }
      if (sub === 'rollback') {
        const v = rollbackUpdate(installDir, runtime.audit, actorName());
        ctx.out(v === undefined ? 'Nothing to roll back.' : `Rolled back to ${v}.`);
        return 0;
      }
      if (sub !== 'apply' || target === undefined) throw new Error(`usage: ${this.usage}`);
      // A folder (e.g. a USB stick): take its newest update file.
      const file = statSync(target).isDirectory() ? findUpdates(target)[0]?.path : target;
      if (file === undefined) throw new Error(`No .uasupdate file in ${target}`);
      const main = join(installDir, 'dist', 'src', 'control', 'cli', 'main.js');
      const r = await applyUpdate(JSON.parse(readFileSync(file, 'utf8')), {
        installDir,
        publicKey: ctx.config.updates.publicKey,
        audit: runtime.audit,
        actor: actorName(),
        // The new build must at least start.
        healthCheck: async () =>
          !existsSync(main) ||
          (await promisify(execFile)(process.execPath, [main]).then(
            () => true,
            () => false
          )),
      });
      ctx.out(
        r.applied ? `Updated ${r.from} → ${r.to} (${r.files} files).` : `Already at ${r.from}; ${r.to} is not newer.`
      );
      return 0;
    } catch (err) {
      ctx.err((err as Error).message);
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
