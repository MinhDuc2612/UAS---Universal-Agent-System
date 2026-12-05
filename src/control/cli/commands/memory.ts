/**
 * UAS — `uas memory` command (CC-001).
 *
 * Operate on the memory vault (RT-004). Subcommands:
 *   uas memory list
 *   uas memory search <query>
 *   uas memory show <id>
 *   uas memory add <title> <body...>
 */
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const memoryCommand: Command = {
  name: 'memory',
  description: 'memory vault (list/search/show/add)',
  usage: 'uas memory <list | search <query> | show <id> | add <title> <body...>>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, ...rest] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    try {
      switch (sub) {
        case 'list': {
          const ids = runtime.memory.list();
          if (ids.length === 0) ctx.out('No memories.');
          for (const id of ids) ctx.out(id);
          return 0;
        }
        case 'search': {
          const query = rest.join(' ').trim();
          if (query === '') {
            ctx.err('Usage: uas memory search <query>');
            return 2;
          }
          const results = runtime.memory.search(query, { limit: 20 });
          if (results.length === 0) ctx.out('No matches.');
          for (const r of results) {
            ctx.out(`${r.memory.id}  [${r.score}]  ${r.memory.title}`);
            ctx.out(`  ${r.excerpt}`);
          }
          return 0;
        }
        case 'show': {
          const id = rest[0];
          if (id === undefined) {
            ctx.err('Usage: uas memory show <id>');
            return 2;
          }
          try {
            const read = runtime.memory.read(id);
            ctx.out(`# ${read.memory.title} (${read.memory.id})`);
            ctx.out(`status: ${read.status}${read.supersededBy ? ` → ${read.supersededBy}` : ''}`);
            ctx.out('');
            ctx.out(read.memory.body);
            return 0;
          } catch (err) {
            ctx.err(String(err));
            return 1;
          }
        }
        case 'add': {
          if (rest.length < 2) {
            ctx.err('Usage: uas memory add <title> <body...>');
            return 2;
          }
          const title = rest[0]!;
          const body = rest.slice(1).join(' ');
          try {
            const { memory } = runtime.memory.save({ title, body });
            ctx.out(`Saved memory ${memory.id}`);
            return 0;
          } catch (err) {
            ctx.err(String(err));
            return 1;
          }
        }
        default:
          ctx.err('Usage: uas memory <list | search <query> | show <id> | add <title> <body...>>');
          return 2;
      }
    } finally {
      if (close) runtime.close();
    }
  },
};
