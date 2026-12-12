/**
 * UAS — `uas statusline` command (CC-017).
 *
 * Print one line for a terminal status bar: session count, running tasks, and
 * open work items. No network. `uas statusline`.
 */
import { isOpen, WorkItems } from '../../../runtime/work-items.js';
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const RUNNING = new Set(['assigned', 'executing', 'verifying']);

export const statuslineCommand: Command = {
  name: 'statusline',
  description: 'one line: sessions, running tasks, open work items',
  usage: 'uas statusline',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const sessions = runtime.sessions.listSessions().length;
      const running = runtime.tasks.listTasks().filter((t) => RUNNING.has(t.state)).length;
      const open = new WorkItems(runtime.storage).list().filter(isOpen).length;
      ctx.out(
        `UAS · ${sessions} session${sessions === 1 ? '' : 's'} · ${running} running · ${open} work item${open === 1 ? '' : 's'}`
      );
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
