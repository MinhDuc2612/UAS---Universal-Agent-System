/**
 * UAS — `uas work` command (ECC `scripts/work-items.js` parity).
 *
 *   uas work list [--all]                                      open items (all with --all)
 *   uas work show <id>
 *   uas work add <title…> [--id <id>] [--status s] [--priority p] [--url u] [--source s]
 *                                                              add, or change the item with --id
 *   uas work close <id> [--status done]
 *   uas work claim <id> --owner <name> [--as agent|human]
 *   uas work sync-github --repo <owner/repo> [--limit 50]      open PRs and issues, via `gh`
 */
import { isOpen, WorkItems, type WorkItem } from '../../../runtime/work-items.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const USAGE =
  'uas work <list [--all] | show <id> | add <title…> [--id <id>] [--status s] [--priority p] [--url u] | close <id> [--status done] | claim <id> --owner <name> [--as agent|human] | sync-github --repo <owner/repo> [--limit n]>';

const line = (w: WorkItem): string =>
  [w.id, w.status, w.priority ?? '', w.title, w.owner !== undefined ? `(${w.owner})` : ''].filter(Boolean).join('  ');

export const workCommand: Command = {
  name: 'work',
  description: 'work items: your to-do list, handoffs, GitHub PRs and issues',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', id, ...rest] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    const work = new WorkItems(runtime.storage);
    try {
      switch (action) {
        case 'list': {
          const items = work.list().filter((w) => flagBool(args, 'all') || isOpen(w));
          if (items.length === 0) ctx.out('No open work items. Add one: uas work add <title>');
          for (const w of items) ctx.out(line(w));
          return 0;
        }
        case 'show': {
          const w = id === undefined ? undefined : work.get(id);
          if (w === undefined) {
            ctx.err(`No work item "${id ?? ''}".`);
            return 1;
          }
          for (const [k, v] of Object.entries(w)) ctx.out(`${k.padEnd(10)} ${String(v)}`);
          return 0;
        }
        case 'add': {
          const title = [id, ...rest].filter((p) => p !== undefined).join(' ');
          const w = work.upsert(
            {
              ...(title !== '' ? { title } : {}),
              status: flagString(args, 'status'),
              priority: flagString(args, 'priority'),
              url: flagString(args, 'url'),
              source: flagString(args, 'source'),
            },
            flagString(args, 'id')
          );
          ctx.out(line(w));
          return 0;
        }
        case 'close':
          ctx.out(line(work.close(id ?? '', flagString(args, 'status') ?? 'done')));
          return 0;
        case 'claim': {
          const owner = flagString(args, 'owner');
          const as = flagString(args, 'as') ?? 'human';
          if (owner === undefined || (as !== 'agent' && as !== 'human')) {
            ctx.err('Usage: uas work claim <id> --owner <name> [--as agent|human]');
            return 2;
          }
          ctx.out(line(work.claim(id ?? '', owner, as)));
          return 0;
        }
        case 'sync-github': {
          const repo = flagString(args, 'repo');
          if (repo === undefined) {
            ctx.err('Usage: uas work sync-github --repo <owner/repo> [--limit n]');
            return 2;
          }
          const r = work.syncGithub(repo, Number(flagString(args, 'limit') ?? 50));
          ctx.out(`${repo}: ${r.added} new, ${r.updated} updated, ${r.closed} closed`);
          return 0;
        }
        default:
          ctx.err(`Usage: ${USAGE}`);
          return 2;
      }
    } catch (err) {
      ctx.err((err as Error).message);
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
