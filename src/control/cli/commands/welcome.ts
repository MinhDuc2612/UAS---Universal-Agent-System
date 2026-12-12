/**
 * UAS — `uas welcome` command (CC-019).
 *
 * Print the version and the first three commands after an install, update, or
 * reconfigure. Reads no project files and sends nothing.
 * `uas welcome [--action installed|updated|configured] [--json]`.
 */
import { flagBool, flagString } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { UAS_VERSION } from '../../../runtime/factory.js';

const ACTIONS = ['installed', 'updated', 'configured'] as const;
type Action = (typeof ACTIONS)[number];

const COMMANDS = ['uas run "your task"', 'uas status', 'uas feedback'];

const HEADINGS: Record<Action, string> = {
  installed: 'UAS is installed',
  updated: 'UAS is updated',
  configured: 'UAS is configured',
};

export const welcomeCommand: Command = {
  name: 'welcome',
  description: 'print the version and the first three commands',
  usage: 'uas welcome [--action installed|updated|configured] [--json]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const raw = flagString(args, 'action') ?? 'installed';
    const action = (ACTIONS as readonly string[]).includes(raw) ? (raw as Action) : undefined;
    if (action === undefined) {
      ctx.err(`Unknown --action '${raw}'. Use one of: ${ACTIONS.join(', ')}`);
      return 2;
    }
    if (flagBool(args, 'json')) {
      ctx.out(JSON.stringify({ version: UAS_VERSION, action, commands: COMMANDS }, null, 2));
      return 0;
    }
    ctx.out(HEADINGS[action]);
    ctx.out(`UAS ${UAS_VERSION}`);
    ctx.out('');
    ctx.out('First three commands:');
    for (const command of COMMANDS) {
      ctx.out(`  ${command}`);
    }
    ctx.out('');
    ctx.out('Run `uas run "your task"` to start.');
    return 0;
  },
};
