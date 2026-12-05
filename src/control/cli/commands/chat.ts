/**
 * UAS — `uas chat` command (CC-001).
 *
 * A single chat turn: `uas chat "message" [--session <id>] [--model <id>]`.
 * Reuses a session for continuity (created on demand), runs one agent-loop
 * turn, and prints the assistant reply. Exit code 0 on success, 1 on failure.
 */
import type { AgentResult } from '../../../runtime/agent-loop.js';
import { askOnTerminal, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const chatCommand: Command = {
  name: 'chat',
  description: 'one chat turn (session-aware)',
  usage: 'uas chat "<message>" [--session <id>] [--model <id>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const message = args.positionals.join(' ').trim();
    if (message === '') {
      ctx.err('Usage: uas chat "<message>"');
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx, askOnTerminal);
    try {
      const result: AgentResult = await runtime.runTask({
        task: message,
        ...(flagString(args, 'model') !== undefined ? { model: flagString(args, 'model') } : {}),
        ...(flagString(args, 'session') !== undefined ? { sessionId: flagString(args, 'session') } : {}),
      });
      ctx.out(`\n${result.finalText}`);
      if (result.sessionId !== undefined) ctx.out(`\n(session: ${result.sessionId})`);
      if (!result.ok && result.error !== undefined) ctx.out(`error: ${result.error}`);
      return result.ok ? 0 : 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
