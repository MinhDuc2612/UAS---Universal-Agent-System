/**
 * UAS — the UAS agent as one MCP tool (IP-005..IP-009).
 *
 * Cursor, VS Code, Claude Code, OpenCode and Codex are MCP clients. They start
 * `uas mcp` and get one tool, `run_task`: UAS works on a task with its own agent
 * loop and its own models, and returns the answer plus a diff of every file it
 * changed. While it works, each step is an MCP progress message.
 *
 * Security: a task runs in a session of the ACP agent (`./zed.ts`) inside this
 * process, so the per-session sandbox, the SG-001 rules, org policy and "ask
 * first" are that one implementation, not a copy. Its permission question goes to
 * the user as an MCP elicitation. A client that cannot show questions (OpenCode)
 * gets no approvals: file changes are refused unless the user started `uas mcp`
 * with `--allow-edits`. The calling model cannot turn that on.
 */
import { homedir } from 'node:os';
import { dirname, resolve } from 'node:path';
import type { UasId } from '../../types/index.js';
import type { ToolDefinition } from '../../intelligence/providers/interface.js';
import type { UasRuntime } from '../../runtime/factory.js';
import type { ToolResult } from '../../runtime/tool-executor.js';
import type { SandboxBackend } from '../../security/sandbox.js';
import type {
  AcpNewSessionResult,
  AcpPromptResult,
  AcpRequestPermissionParams,
  AcpSessionNotification,
  AcpSessionUpdate,
} from '../acp.js';
import { InMemoryTransportPair } from '../mcp/protocol.js';
import { JsonRpcClient, type McpCall, type McpTools } from '../mcp/server.js';
import { PERMISSION_OPTIONS, createZedAcpAgent, editorPolicy, type ZedAcpAgent } from './zed.js';

export interface McpAgentOptions {
  readonly runtime: UasRuntime;
  /** Project folder when the client does not tell its own (the folder `uas mcp` was started in). */
  readonly cwd: string;
  /** Model id to request. Defaults to the runtime default. */
  readonly model?: UasId | undefined;
  readonly maxIterations?: number | undefined;
  /** File changes in the project run without a question. Commands and protected files still ask. */
  readonly allowEdits?: boolean | undefined;
  readonly sandboxBackend?: SandboxBackend | undefined;
  /** How often to say "still working" (default 10 s): clients stop a call that stays silent. */
  readonly heartbeatMs?: number | undefined;
}

const RUN_TASK: ToolDefinition = {
  name: 'run_task',
  description:
    'Give a coding task to the UAS agent. It works in the open project with its own models, memory and security ' +
    'rules: it reads, searches and edits files, then returns its answer and a diff of each changed file. ' +
    'It does not see this conversation, so put everything it needs in the task.',
  parameters: {
    type: 'object',
    properties: {
      task: { type: 'string', description: 'The complete task.' },
      session: { type: 'string', description: 'Continue an earlier task: the session id from its result.' },
    },
    required: ['task'],
  },
};

/** One running task. */
interface Run {
  readonly call: McpCall;
  /** The agent's last text: its answer. */
  answer: string;
  /** Path → text before the first change and after the last one. */
  readonly changes: Map<string, { readonly before: string; after: string }>;
  /** Actions refused because the client cannot show a question. */
  unasked: number;
}

/** MCP tools that run UAS tasks. */
export class McpAgent implements McpTools {
  private readonly agent: ZedAcpAgent;
  private readonly rpc: JsonRpcClient;
  private readonly ready: Promise<unknown>;
  /** Sessions opened by this process (others are loaded from storage). */
  private readonly open = new Set<UasId>();
  private readonly runs = new Map<UasId, Run>();

  constructor(private readonly options: McpAgentOptions) {
    const pair = new InMemoryTransportPair();
    this.agent = createZedAcpAgent(pair.b, {
      runtime: options.runtime,
      model: options.model,
      maxIterations: options.maxIterations,
      permissions: editorPolicy(options.allowEdits),
      sandboxBackend: options.sandboxBackend,
      agentId: 'mcp-agent',
    });
    this.rpc = new JsonRpcClient(pair.a, {
      request: (_method, params) => this.permission(params as AcpRequestPermissionParams),
      notification: (_method, params) => {
        const { sessionId, update } = params as AcpSessionNotification;
        const run = this.runs.get(sessionId);
        if (run !== undefined) record(run, update);
      },
    });
    this.ready = this.rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
  }

  definitions(): ToolDefinition[] {
    return [RUN_TASK];
  }

  async execute(name: string, input: Record<string, unknown>, signal: AbortSignal, call: McpCall): Promise<ToolResult> {
    const { task, session } = input;
    if (name !== RUN_TASK.name) return failed(`Unknown tool: ${name}`);
    if (typeof task !== 'string' || task.trim() === '') return failed('run_task: `task` is required');
    if (session !== undefined && typeof session !== 'string') return failed('run_task: `session` must be text');
    try {
      return await this.run(task, session, signal, call);
    } catch (err) {
      return failed(err instanceof Error ? err.message : String(err));
    }
  }

  private async run(
    task: string,
    session: string | undefined,
    signal: AbortSignal,
    call: McpCall
  ): Promise<ToolResult> {
    await this.ready;
    const id = await this.openSession(session, await this.projectRoot(call));
    if (this.runs.has(id)) return failed(`Session ${id} still works on another task.`);

    const run: Run = { call, answer: '', changes: new Map(), unasked: 0 };
    this.runs.set(id, run);
    const stop = (): void => this.rpc.notify('session/cancel', { sessionId: id });
    signal.addEventListener('abort', stop, { once: true });
    const heartbeat = setInterval(() => call.progress('Still working'), this.options.heartbeatMs ?? 10_000);
    try {
      const prompt = this.rpc.request<AcpPromptResult>('session/prompt', {
        sessionId: id,
        prompt: [{ type: 'text', text: task }],
      });
      if (signal.aborted) stop(); // cancelled before the listener was there
      const { stopReason } = await prompt;
      return { ok: true, output: report(id, run, stopReason) };
    } catch (err) {
      // Keep the diffs: files that changed before the error stay changed.
      return failed(`${err instanceof Error ? err.message : String(err)}\n\n${report(id, run, 'error')}`);
    } finally {
      clearInterval(heartbeat);
      signal.removeEventListener('abort', stop);
      this.runs.delete(id);
    }
  }

  private async openSession(session: string | undefined, cwd: string): Promise<UasId> {
    if (session !== undefined && this.open.has(session)) return session;
    const id =
      session === undefined
        ? (await this.rpc.request<AcpNewSessionResult>('session/new', { cwd, mcpServers: [] })).sessionId
        : session;
    if (session !== undefined) await this.rpc.request('session/load', { sessionId: id, cwd, mcpServers: [] });
    this.open.add(id);
    return id;
  }

  /** The folder the task may work in. Never the whole disk or the whole home folder. */
  private async projectRoot(call: McpCall): Promise<string> {
    const root = resolve((await call.root?.()) ?? this.options.cwd);
    if (root === dirname(root) || root === resolve(homedir()))
      throw new Error(`Open a project folder first. UAS does not work in ${root}.`);
    return root;
  }

  /** The agent asks before an action: pass the question to the user. No clear answer = no. */
  private async permission(p: AcpRequestPermissionParams): Promise<unknown> {
    const run = this.runs.get(p.sessionId);
    if (run?.call.ask === undefined) {
      if (run !== undefined) run.unasked++;
      return { outcome: { outcome: 'cancelled' } };
    }
    const names = PERMISSION_OPTIONS.map((o) => o.name);
    const answer = await run.call.ask(question(p.toolCall), names);
    const option = PERMISSION_OPTIONS.find((o) => o.name === answer);
    return {
      outcome: option === undefined ? { outcome: 'cancelled' } : { outcome: 'selected', optionId: option.optionId },
    };
  }

  /** Stop every running task. */
  close(): void {
    this.agent.close();
    this.rpc.close();
  }
}

function failed(error: string): ToolResult {
  return { ok: false, output: '', error };
}

/** Follow the agent: its text, its steps and its file changes. */
function record(run: Run, update: AcpSessionUpdate): void {
  if (update.sessionUpdate === 'agent_message_chunk' && update.content.type === 'text') {
    run.answer = update.content.text;
    run.call.progress(update.content.text.slice(0, 200));
  } else if (update.sessionUpdate === 'tool_call') {
    run.call.progress(update.title);
  } else if (update.sessionUpdate === 'tool_call_update') {
    for (const c of update.content ?? []) {
      if (c.type !== 'diff') continue;
      const seen = run.changes.get(c.path);
      if (seen !== undefined) seen.after = c.newText;
      else run.changes.set(c.path, { before: c.oldText ?? '', after: c.newText });
    }
  }
}

const MAX_FIELD = 4_000;

/**
 * The question text. It shows the complete action, because the user approves what
 * it says: a cut is stated, and characters that could hide text are made visible.
 */
function question(call: AcpRequestPermissionParams['toolCall']): string {
  const fields = Object.entries((call.rawInput ?? {}) as Record<string, unknown>).map(([key, value]) => {
    const text = typeof value === 'string' ? value : JSON.stringify(value);
    const cut = text.length > MAX_FIELD ? ` (CUT: first ${MAX_FIELD} of ${text.length} characters)` : '';
    return `${key}${cut}:\n${text.slice(0, MAX_FIELD)}`;
  });
  return `UAS wants to ${call.title ?? 'use a tool'}\n\n${fields.join('\n\n')}`.replace(
    // Control characters (except tab and newline) and direction marks.
    /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩]/g,
    (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`
  );
}

const MAX_DIFF = 20_000;

/** The tool result: answer, changed files, what was refused, and how to go on. */
function report(id: UasId, run: Run, stopReason: AcpPromptResult['stopReason'] | 'error'): string {
  const parts = [run.answer];
  if (stopReason === 'cancelled') parts.push('The task was stopped before it was complete.');
  if (stopReason === 'max_turn_requests') parts.push('The task used all its steps. It may not be complete.');
  for (const [path, { before, after }] of run.changes) {
    const diff = lineDiff(path, before, after);
    if (diff === '') continue;
    const cut = diff.length > MAX_DIFF ? `\n(diff cut: read ${path} for the rest)` : '';
    parts.push(`\`\`\`diff\n${diff.slice(0, MAX_DIFF)}\n\`\`\`${cut}`);
  }
  if (run.unasked > 0)
    parts.push(
      `${run.unasked} action(s) were refused: they need the user's approval, and ${run.call.client} cannot show ` +
        'the question. The user can allow file changes with `uas connect <tool> --allow-edits`.'
    );
  parts.push(`Session: ${id}`);
  return parts.filter((p) => p !== '').join('\n\n');
}

/**
 * A unified diff of one file.
 * ponytail: one hunk from the first to the last changed line, so two far-apart
 * edits also show the lines between them. Use a real diff (Myers) if that gets too long.
 */
export function lineDiff(path: string, before: string, after: string): string {
  if (before === after) return '';
  const a = before === '' ? [] : before.split('\n');
  const b = after === '' ? [] : after.split('\n');
  let start = 0;
  while (start < a.length && start < b.length && a[start] === b[start]) start++;
  let end = 0;
  while (end < a.length - start && end < b.length - start && a[a.length - 1 - end] === b[b.length - 1 - end]) end++;
  const from = Math.max(0, start - 3);
  const tail = Math.min(3, end);
  const size = (lines: readonly string[]): string => {
    const count = lines.length - end + tail - from;
    return `${count === 0 ? 0 : from + 1},${count}`;
  };
  return [
    `--- ${before === '' ? '/dev/null' : path}`,
    `+++ ${path}`,
    `@@ -${size(a)} +${size(b)} @@`,
    ...a.slice(from, start).map((l) => ` ${l}`),
    ...a.slice(start, a.length - end).map((l) => `-${l}`),
    ...b.slice(start, b.length - end).map((l) => `+${l}`),
    ...a.slice(a.length - end, a.length - end + tail).map((l) => ` ${l}`),
  ].join('\n');
}
