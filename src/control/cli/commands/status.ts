/**
 * UAS — `uas status` command (CC-001).
 *
 * Report runtime status: working directory, storage backend, registered
 * providers, and session/task counts. No network calls (providers are listed
 * by id, not by live model discovery).
 */
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const statusCommand: Command = {
  name: 'status',
  description: 'runtime status (providers, sessions, tasks)',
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
      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
