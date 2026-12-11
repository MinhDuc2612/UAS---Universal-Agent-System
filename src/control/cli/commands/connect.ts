/**
 * UAS — `uas connect <tool>` command (IP-005..IP-009).
 *
 * Adds UAS to the project settings of Cursor, VS Code, Claude Code, OpenCode or Codex.
 */
import { realpathSync } from 'node:fs';
import { delimiter, join } from 'node:path';
import { CODING_TOOLS, connectTool } from '../../../interop/connect.js';
import { flagBool, flagString } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

/** `uas` when the shell finds this same program under that name, else its full path. */
function ownCommand(): string[] {
  const real = (path: string): string | undefined => {
    try {
      return realpathSync(path);
    } catch {
      return undefined;
    }
  };
  const script = real(process.argv[1] ?? '') ?? 'uas';
  const onPath = (process.env['PATH'] ?? '').split(delimiter).some((dir) => real(join(dir, 'uas')) === script);
  return onPath ? ['uas'] : [process.execPath, script];
}

export const connectCommand: Command = {
  name: 'connect',
  description: 'add UAS to a coding tool (cursor, vscode, claude-code, opencode, codex)',
  usage:
    `uas connect <${Object.keys(CODING_TOOLS).join('|')}> [--model <id>] [--allow-edits]   (run it in your project)\n` +
    '  --allow-edits  UAS changes project files without a question (commands and protected files still ask)',
  run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const id = args.positionals[0] ?? '';
    const tool = Object.hasOwn(CODING_TOOLS, id) ? CODING_TOOLS[id] : undefined;
    if (tool === undefined) {
      ctx.err(id === '' ? 'Name one tool.' : `Unknown tool: ${id}`);
      ctx.err(connectCommand.usage);
      return Promise.resolve(2);
    }
    const model = flagString(args, 'model');
    const allowEdits = flagBool(args, 'allow-edits');
    const own = ownCommand();
    const result = connectTool(tool, ctx.cwd, [
      ...own,
      'mcp',
      ...(model !== undefined ? ['--model', model] : []),
      ...(allowEdits ? ['--allow-edits'] : []),
    ]);
    if (!result.written) {
      ctx.err(`I did not change ${result.file}: it has a form that I cannot edit safely. Add this to it:\n`);
      ctx.err(result.text);
      return Promise.resolve(1);
    }
    ctx.out(`UAS is in ${result.file}`);
    ctx.out(`Next: ${tool.next}`);
    if (!tool.asks && !allowEdits)
      ctx.out(
        `${tool.name} cannot show the questions of UAS, so UAS can read here but not change files. ` +
          `To allow file changes: uas connect ${id} --allow-edits`
      );
    if (own.length > 1)
      ctx.out(
        'The file has a path of this computer in it, so do not commit it. (`npm link` in the UAS folder prevents this.)'
      );
    return Promise.resolve(0);
  },
};
