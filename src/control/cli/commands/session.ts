/**
 * UAS — `uas session` command (ECC `scripts/session-inspect.js` parity).
 *
 *   uas session list                         sessions, newest first
 *   uas session inspect <id|latest> [--json] one session: messages, tool calls, errors, its task
 */
import type { Session, Task } from '../../../runtime/state.js';
import { flagBool, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const USAGE = 'uas session <list | inspect <id|latest> [--json]>';

export interface SessionSnapshot {
  readonly id: string;
  readonly model?: string;
  readonly createdAt: string;
  readonly updatedAt: string;
  /** Messages per role. */
  readonly messages: Record<string, number>;
  /** Calls per tool name. */
  readonly toolCalls: Record<string, number>;
  readonly toolErrors: number;
  readonly provenance: Session['provenance'];
  readonly task?: { readonly id: string; readonly title: string; readonly state: string };
  /** The last text the session has, cut to 200 characters. */
  readonly lastText?: string;
}

export function inspectSession(session: Session, task?: Task): SessionSnapshot {
  const messages: Record<string, number> = {};
  const toolCalls: Record<string, number> = {};
  let toolErrors = 0;
  let lastText: string | undefined;
  for (const m of session.messages) {
    messages[m.role] = (messages[m.role] ?? 0) + 1;
    for (const b of m.content) {
      if (b.type === 'toolCall') toolCalls[b.name] = (toolCalls[b.name] ?? 0) + 1;
      else if (b.type === 'toolResult' && b.isError === true) toolErrors++;
      else if (b.type === 'text' && b.text.trim() !== '') lastText = b.text.trim().slice(0, 200);
    }
  }
  return {
    id: session.id,
    ...(session.model !== undefined ? { model: session.model } : {}),
    createdAt: new Date(session.createdAt).toISOString(),
    updatedAt: new Date(session.updatedAt).toISOString(),
    messages,
    toolCalls,
    toolErrors,
    provenance: session.provenance,
    ...(task !== undefined ? { task: { id: task.id, title: task.title, state: task.state } } : {}),
    ...(lastText !== undefined ? { lastText } : {}),
  };
}

const counts = (r: Record<string, number>): string =>
  Object.entries(r)
    .map(([k, n]) => `${k} ${n}`)
    .join(', ') || 'none';

export const sessionCommand: Command = {
  name: 'session',
  description: 'list sessions and inspect one (messages, tool calls, errors, task)',
  usage: USAGE,
  run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', target] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    try {
      const sessions = runtime.sessions.listSessions().sort((a, b) => b.updatedAt - a.updatedAt);
      if (action === 'list') {
        if (sessions.length === 0) ctx.out('No sessions yet.');
        for (const s of sessions)
          ctx.out(`${s.id}  ${new Date(s.updatedAt).toISOString()}  ${s.messages.length} messages  ${s.model ?? ''}`);
        return Promise.resolve(0);
      }
      if (action !== 'inspect' || target === undefined) {
        ctx.err(`Usage: ${USAGE}`);
        return Promise.resolve(2);
      }
      const session = target === 'latest' ? sessions[0] : runtime.sessions.getSession(target);
      if (session === undefined) {
        ctx.err(target === 'latest' ? 'No sessions yet.' : `No session "${target}". See: uas session list`);
        return Promise.resolve(1);
      }
      const taskId = session.provenance.taskId;
      const snap = inspectSession(session, taskId !== undefined ? runtime.tasks.getTask(taskId) : undefined);
      if (flagBool(args, 'json')) {
        ctx.out(JSON.stringify(snap, null, 2));
        return Promise.resolve(0);
      }
      ctx.out(`session    ${snap.id}`);
      if (snap.model !== undefined) ctx.out(`model      ${snap.model}`);
      ctx.out(`time       ${snap.createdAt} .. ${snap.updatedAt}`);
      ctx.out(`messages   ${counts(snap.messages)}`);
      ctx.out(`tool calls ${counts(snap.toolCalls)}${snap.toolErrors > 0 ? `  (${snap.toolErrors} failed)` : ''}`);
      if (snap.task !== undefined) ctx.out(`task       ${snap.task.id} ${snap.task.state}: ${snap.task.title}`);
      if (snap.lastText !== undefined) ctx.out(`last text  ${snap.lastText}`);
      return Promise.resolve(0);
    } finally {
      if (close) runtime.close();
    }
  },
};
