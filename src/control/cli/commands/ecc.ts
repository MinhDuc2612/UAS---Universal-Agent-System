/**
 * UAS — `uas ecc` command (SE-001 – SE-007).
 *
 * Use the ECC content imported from `ecc.root` (config):
 *   uas ecc list [kind]                         counts, or names of one kind
 *   uas ecc command <name> [args…] [--model]    run a command as a task (SE-002)
 *   uas ecc workflow <name> [--args <json>]     run a workflow (SE-006)
 *
 * Agents, skills, rules and contexts are used through `uas run --agent
 * ecc:<name> --skill … --rule … --profile …`.
 */
import { askOnTerminal, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { ECC_KINDS, type EccKind } from '../../../ecosystem/adapters/ecc.js';

const USAGE = 'uas ecc <list [kind] | command <name> [args…] | workflow <name> [--args <json>]> [--model <id>]';

export const eccCommand: Command = {
  name: 'ecc',
  description: 'use imported ECC content (list/command/workflow)',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, name, ...rest] = args.positionals;
    const model = flagString(args, 'model');
    const { runtime, close } = runtimeFor(ctx, askOnTerminal);
    try {
      const content = await runtime.inherited();
      if (content === undefined) {
        ctx.err('No ECC content: set "ecc": { "root": "<path to an ECC checkout>" } in ~/.uas/config.json');
        return 1;
      }
      switch (sub) {
        case 'list': {
          if (name === undefined) {
            for (const kind of ECC_KINDS) ctx.out(`${kind.padEnd(9)} ${content.list(kind).length}`);
            return 0;
          }
          if (!(ECC_KINDS as readonly string[]).includes(name)) {
            ctx.err(`Unknown kind "${name}". Kinds: ${ECC_KINDS.join(', ')}`);
            return 2;
          }
          for (const cap of content.list(name as EccKind))
            ctx.out(`${cap.source}:${cap.name}  ${cap.description.slice(0, 100)}`);
          return 0;
        }
        case 'command': {
          if (name === undefined) break;
          const result = await runtime.runTask({
            task: content.command(name, rest.join(' ')),
            ...(model !== undefined ? { model } : {}),
          });
          ctx.out(result.finalText);
          if (result.error !== undefined) ctx.err(`error: ${result.error}`);
          return result.ok ? 0 : 1;
        }
        case 'workflow': {
          if (name === undefined) break;
          const raw = flagString(args, 'args');
          const result = await runtime.runWorkflow(name, raw === undefined ? {} : (JSON.parse(raw) as unknown), {
            ...(model !== undefined ? { model } : {}),
            log: (line) => ctx.err(line),
          });
          ctx.out(JSON.stringify(result, null, 2));
          return 0;
        }
      }
      ctx.err(`Usage: ${USAGE}`);
      return 2;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
