/**
 * UAS — governance commands.
 *
 *   uas kill [--reason <text>]        stop every agent on this machine now (SG-016)
 *   uas kill --release                let agents run again
 *   uas kill --status
 *   uas classify <path> [<level>]     show or set a file's level (SG-013)
 *   uas classify --list               files with their own level
 */
import { CLASSIFICATION_LEVELS, type ClassificationLevel } from '../../../security/classification.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const actorName = (): string => process.env.USER ?? process.env.USERNAME ?? 'cli';

export const killCommand: Command = {
  name: 'kill',
  description: 'emergency stop: halt all agent runs (--release to resume)',
  usage: 'uas kill [--reason <text>] | --release | --status',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const ks = runtime.killSwitch;
      if (flagBool(args, 'status')) {
        const s = ks.state();
        ctx.out(
          s.engaged ? `ENGAGED by ${s.by ?? '?'} at ${s.at ?? '?'}${s.reason ? `: ${s.reason}` : ''}` : 'released'
        );
        return 0;
      }
      if (flagBool(args, 'release')) {
        ctx.out(
          ks.release(actorName())
            ? 'Released. Agents may run again (continue a stopped run with its session id).'
            : 'Not engaged.'
        );
        return 0;
      }
      ks.engage(actorName(), flagString(args, 'reason'));
      ctx.out('Kill switch ENGAGED. Running agents stop within 1 s; new runs are refused. Resume: uas kill --release');
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const classifyCommand: Command = {
  name: 'classify',
  description: 'file classification: public, internal, confidential, secret',
  usage: `uas classify <path> [${CLASSIFICATION_LEVELS.join('|')}|clear] | --list`,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const c = runtime.classifier;
      if (flagBool(args, 'list')) {
        const file = c.read();
        ctx.out(`default: ${file.default}`);
        for (const r of file.rules) ctx.out(`rule  ${r.match} → ${r.level}`);
        for (const [path, level] of Object.entries(file.files)) ctx.out(`file  ${path} → ${level}`);
        return 0;
      }
      const [path, level] = args.positionals;
      if (path === undefined) {
        ctx.err(this.usage);
        return 2;
      }
      if (level === undefined) {
        ctx.out(`${path}: ${c.levelOf(path)}`);
        return 0;
      }
      if (level !== 'clear' && !(CLASSIFICATION_LEVELS as readonly string[]).includes(level)) {
        ctx.err(`Unknown level "${level}". Use: ${CLASSIFICATION_LEVELS.join(', ')}, clear`);
        return 2;
      }
      c.set(path, level === 'clear' ? undefined : (level as ClassificationLevel), actorName());
      ctx.out(`${path}: ${c.levelOf(path)}`);
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
