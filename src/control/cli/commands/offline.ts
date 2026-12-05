/**
 * UAS — offline data commands (IF-009).
 *
 *   uas backup <file> [--force]   save sessions, tasks and memories to one file
 *   uas restore <file>            add them back (never deletes; safety backup first)
 *   uas sync <folder>             sync with a shared folder (USB, NAS, Syncthing…)
 */
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
  readSnapshot,
  restoreSnapshot,
  syncWithFolder,
  takeSnapshot,
  writeSnapshot,
} from '../../../infrastructure/offline-sync/index.js';
import { resolveHomeDir } from '../../../runtime/factory.js';
import { flagBool, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

/** Run `body` with a runtime; print errors as one line and exit 1. */
async function withRuntime(
  ctx: CliContext,
  body: (runtime: ReturnType<typeof runtimeFor>['runtime']) => number
): Promise<number> {
  const { runtime, close } = runtimeFor(ctx);
  try {
    return body(runtime);
  } catch (err) {
    ctx.err(err instanceof Error ? err.message : String(err));
    return 1;
  } finally {
    if (close) runtime.close();
  }
}

export const backupCommand: Command = {
  name: 'backup',
  description: 'save sessions, tasks and memories to one file',
  usage: 'uas backup <file> [--force]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const file = args.positionals[0];
    if (file === undefined) {
      ctx.err(`Usage: ${this.usage}`);
      return 2;
    }
    const path = resolve(ctx.cwd, file);
    if (existsSync(path) && !flagBool(args, 'force')) {
      ctx.err(`${path} already exists. Use --force to replace it.`);
      return 1;
    }
    return withRuntime(ctx, (runtime) => {
      const snapshot = takeSnapshot(runtime);
      writeSnapshot(path, snapshot);
      ctx.out(`Backup written: ${path}`);
      ctx.out(`${Object.keys(snapshot.entries).length} records, ${snapshot.memories.length} memories.`);
      ctx.out('It contains your conversations. Keep it private.');
      return 0;
    });
  },
};

export const restoreCommand: Command = {
  name: 'restore',
  description: 'restore a backup (adds and overwrites; never deletes)',
  usage: 'uas restore <file>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const file = args.positionals[0];
    if (file === undefined) {
      ctx.err(`Usage: ${this.usage}`);
      return 2;
    }
    return withRuntime(ctx, (runtime) => {
      const snapshot = readSnapshot(resolve(ctx.cwd, file)); // Fully validated before any change.
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const safety = join(resolveHomeDir(ctx.config), 'backups', `pre-restore-${stamp}.json`);
      writeSnapshot(safety, takeSnapshot(runtime));
      const report = restoreSnapshot(runtime, snapshot);
      ctx.out(`Restored ${report.records} records and ${report.memoriesAdded} memories.`);
      if (report.memoriesKept > 0) ctx.out(`${report.memoriesKept} memories were already here (kept).`);
      ctx.out(`Your data before the restore: ${safety}`);
      return 0;
    });
  },
};

export const syncCommand: Command = {
  name: 'sync',
  description: 'sync sessions, tasks and memories with a shared folder',
  usage: 'uas sync <folder>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const folder = args.positionals[0];
    if (folder === undefined) {
      ctx.err(`Usage: ${this.usage}`);
      return 2;
    }
    return withRuntime(ctx, (runtime) => {
      const dir = resolve(ctx.cwd, folder);
      const report = syncWithFolder(runtime, dir);
      ctx.out(
        `Synced with ${dir}${report.first ? ' (first sync)' : ''}: ${report.received.length} received, ` +
          `${report.sent.length} sent, ${report.deleted.length} deleted, ${report.memoriesAdded} new memories.`
      );
      for (const conflict of report.conflicts) {
        ctx.out(
          `Conflict: ${conflict.key} changed on both sides. Kept the ${conflict.kept} copy; the other is saved under sync/conflicts/.`
        );
      }
      return 0;
    });
  },
};
