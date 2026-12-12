/**
 * UAS — `uas feedback` command (CC-018).
 *
 * Print where to report a problem, give feedback, or ask for a feature. Sends
 * nothing and reads no project files. `uas feedback [--json]`.
 */
import { flagBool } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const ISSUES = 'https://github.com/MinhDuc2612/UAS---Universal-Agent-System/issues/new';

const LINKS = {
  problem: `${ISSUES}?labels=bug`,
  feedback: ISSUES,
  feature: `${ISSUES}?labels=enhancement`,
};

export const feedbackCommand: Command = {
  name: 'feedback',
  description: 'where to report a problem, give feedback, ask for a feature',
  usage: 'uas feedback [--json]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    if (flagBool(args, 'json')) {
      ctx.out(JSON.stringify(LINKS, null, 2));
      return 0;
    }
    ctx.out('UAS feedback');
    ctx.out('');
    ctx.out('Problem with install or a run:');
    ctx.out(LINKS.problem);
    ctx.out('');
    ctx.out('Quick feedback:');
    ctx.out(LINKS.feedback);
    ctx.out('');
    ctx.out('Feature idea:');
    ctx.out(LINKS.feature);
    ctx.out('');
    ctx.out('UAS sends nothing and reads no project files. Remove secrets before you post.');
    return 0;
  },
};
