/**
 * UAS — `uas connect <tool>` command (IP-005..IP-009).
 *
 * Adds UAS to the project settings of Cursor, VS Code, Claude Code, OpenCode or Codex.
 * With no tool named it is the guided install (ECC `install --guided` parity): it lists
 * the tools and the settings files this project already has. `--dry-run` shows the change.
 */
import { existsSync, realpathSync } from 'node:fs';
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
    `uas connect [<${Object.keys(CODING_TOOLS).join('|')}>[,<tool>…]] [--model <id>] [--allow-edits] [--dry-run]   (run it in your project)\n` +
    '  no tool        list the tools and the settings files this project has\n' +
    '  --allow-edits  UAS changes project files without a question (commands and protected files still ask)\n' +
    '  --dry-run      show the change and write nothing',
  run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const ids = (args.positionals[0] ?? '').split(',').filter((id) => id !== '');
    if (ids.length === 0) {
      ctx.out('Coding tools UAS can join (run this in your project):');
      for (const [id, tool] of Object.entries(CODING_TOOLS)) {
        const found = tool.files.find((f) => existsSync(join(ctx.cwd, f)));
        ctx.out(`  ${id.padEnd(12)} ${tool.name}${found !== undefined ? `   (this project has ${found})` : ''}`);
      }
      ctx.out('Next: uas connect <tool>[,<tool>…] [--dry-run]');
      return Promise.resolve(0);
    }
    const unknown = ids.find((id) => !Object.hasOwn(CODING_TOOLS, id));
    if (unknown !== undefined) {
      ctx.err(`Unknown tool: ${unknown}`);
      ctx.err(connectCommand.usage);
      return Promise.resolve(2);
    }
    const model = flagString(args, 'model');
    const allowEdits = flagBool(args, 'allow-edits');
    const dryRun = flagBool(args, 'dry-run');
    const own = ownCommand();
    const command = [
      ...own,
      'mcp',
      ...(model !== undefined ? ['--model', model] : []),
      ...(allowEdits ? ['--allow-edits'] : []),
    ];
    let code = 0;
    for (const id of ids) {
      const tool = CODING_TOOLS[id]!;
      const result = connectTool(tool, ctx.cwd, command, dryRun);
      if (result.preview === true) {
        ctx.out(`${tool.name}: would write ${result.file}:\n${result.text}`);
        continue;
      }
      if (!result.written) {
        ctx.err(`I did not change ${result.file}: it has a form that I cannot edit safely. Add this to it:\n`);
        ctx.err(result.text);
        code = 1;
        continue;
      }
      ctx.out(`UAS is in ${result.file}`);
      ctx.out(`Next: ${tool.next}`);
      if (!tool.asks && !allowEdits)
        ctx.out(
          `${tool.name} cannot show the questions of UAS, so UAS can read here but not change files. ` +
            `To allow file changes: uas connect ${id} --allow-edits`
        );
    }
    if (own.length > 1 && !dryRun)
      ctx.out(
        'The file has a path of this computer in it, so do not commit it. (`npm link` in the UAS folder prevents this.)'
      );
    return Promise.resolve(code);
  },
};
