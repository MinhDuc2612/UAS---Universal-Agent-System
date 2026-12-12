/**
 * UAS — `uas status` command (CC-001).
 *
 * Report runtime status: working directory, storage backend, registered
 * providers, and session/task counts. No network calls (providers are listed
 * by id, not by live model discovery).
 */
import { isOpen, WorkItems } from '../../../runtime/work-items.js';
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const statusCommand: Command = {
  name: 'status',
  description: 'runtime status (providers, sessions, tasks, work items)',
  usage: 'uas status',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const sessions = runtime.sessions.listSessions().length;
      const tasks = runtime.tasks.listTasks().length;
      ctx.out(`cwd:        ${runtime.cwd}`);
      ctx.out(`storage:    ${runtime.storage.name}`);
      ctx.out(`providers:  ${runtime.listProviders().join(', ') || '(none)'}`);
      ctx.out(`sessions:   ${sessions}`);
      ctx.out(`tasks:      ${tasks}`);
      const open = new WorkItems(runtime.storage).list().filter(isOpen);
      ctx.out(`work items: ${open.length} open, ${open.filter((w) => w.owner !== undefined).length} claimed`);
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
