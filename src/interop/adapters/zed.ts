/**
 * UAS — Zed ACP adapter (IP-001, on the IP-002 ACP v1 wire types).
 *
 * Makes UAS an ACP agent that Zed (or any ACP v1 editor) spawns as a
 * subprocess and talks to over newline-delimited JSON-RPC on stdio:
 *
 *   initialize          — negotiates protocolVersion 1 (pinned, U-6)
 *   session/new         — opens a UAS session bound to the editor's cwd and
 *                         connects the editor's stdio `mcpServers` (ACP: all
 *                         agents MUST support stdio); their tools join the
 *                         session as `mcp__<server>__<tool>`
 *   session/load        — reopens a stored session and replays its history
 *   session/prompt      — runs the UAS agent loop; streams agent text, tool
 *                         calls, tool results and file diffs as session/update
 *   session/cancel      — aborts the running turn (stopReason "cancelled")
 *   session/request_permission (agent → editor) — approval round-trip
 *
 * Security (SG-001/SG-002): each session gets its own tool executor, sandbox
 * (rooted at the session cwd) and permission engine. The editor is only asked
 * when SG-001 returns `approval-required`; a policy `deny` never reaches the
 * editor, and an editor "allow" still runs the tool inside the sandbox — the
 * editor cannot bypass either. Editor replies are validated and fail closed.
 * MCP tools run in their server's own process, outside the UAS sandbox, so the
 * default editor policy asks before each one. A server gets a small base env
 * plus the env the editor gives it — never UAS's own secrets (provider keys).
 *
 * Zed is NOT required for runtime operation: this adapter only wraps
 * `UasRuntime.runTask`, which `uas run` uses headless.
 *
 * Zed settings.json:
 *   "agent_servers": { "UAS": { "command": "uas", "args": ["acp"] } }
 */
import { spawn, type ChildProcess, type ChildProcessByStdio } from 'node:child_process';
import { statSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { z } from 'zod';
import type { UasId } from '../../types/index.js';
import type { ChatMessage, ToolParameterSchema } from '../../intelligence/providers/interface.js';
import type { AgentStopReason } from '../../runtime/agent-loop.js';
import { runtimePolicy, type UasRuntime } from '../../runtime/factory.js';
import { BUILTIN_TOOLS, ToolExecutor, type Executor, type Tool, type ToolResult } from '../../runtime/tool-executor.js';
import type { Operation, PermissionChecker, PermissionRule } from '../../security/permissions.js';
import { Sandbox, type SandboxBackend } from '../../security/sandbox.js';
import { createMcpClient, type McpClient } from '../mcp/client.js';
import { JSON_RPC, RpcError, createStdioTransport, type McpTool, type McpTransport } from '../mcp/protocol.js';
import { JsonRpcClient } from '../mcp/server.js';
import {
  ACP_PROTOCOL_VERSION,
  AcpSession,
  type AcpContentBlock,
  type AcpInitializeResult,
  type AcpNewSessionResult,
  type AcpPermissionOption,
  type AcpPromptResult,
  type AcpSessionUpdate,
  type AcpStopReason,
  type AcpToolCallContent,
  type AcpToolCallFields,
  type AcpToolKind,
} from '../acp.js';

export interface ZedAcpAgentOptions {
  /** The composed runtime (sessions, agent loop). */
  readonly runtime: UasRuntime;
  /** Model id to request. Defaults to the runtime default. */
  readonly model?: UasId | undefined;
  /** Loop iteration cap per prompt turn. */
  readonly maxIterations?: number | undefined;
  /** SG-001 rules for editor sessions. Defaults to `editorPolicy()`. */
  readonly permissions?: readonly PermissionRule[] | undefined;
  /** Isolation backend for `bash` (default: none → bash refuses). */
  readonly sandboxBackend?: SandboxBackend | undefined;
  /** Per-server limit for an editor MCP server to start and list its tools (default 10 s). */
  readonly mcpTimeoutMs?: number | undefined;
  readonly name?: string | undefined;
  readonly version?: string | undefined;
  /** Who runs the sessions, for their provenance (default `zed-acp`). */
  readonly agentId?: string | undefined;
}

/**
 * Default editor policy: reads and searches run freely; file writes and shell
 * commands need the user's approval in the editor; network/config stay denied.
 * `allowEdits` (the user's own choice) lets file writes run without a question.
 */
export function editorPolicy(allowEdits = false): PermissionRule[] {
  return [
    { name: 'allow-file-reads', effect: 'allow', kind: 'file', actions: ['read'] },
    {
      name: 'approve-file-writes',
      effect: 'allow',
      kind: 'file',
      actions: ['write', 'delete'],
      requiresApproval: !allowEdits,
    },
    // MCP tools run outside the UAS sandbox. First matching allow wins, so this precedes allow-tools.
    { name: 'approve-mcp-tools', effect: 'allow', kind: 'tool', match: 'mcp__**', requiresApproval: true },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'approve-commands', effect: 'allow', kind: 'command', requiresApproval: true },
  ];
}

/** Options offered on every permission request (optionId = kind). */
export const PERMISSION_OPTIONS: readonly AcpPermissionOption[] = [
  { optionId: 'allow_once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'allow_always', name: 'Always allow', kind: 'allow_always' },
  { optionId: 'reject_once', name: 'Reject', kind: 'reject_once' },
  { optionId: 'reject_always', name: 'Always reject', kind: 'reject_always' },
];

const STOP_REASON: Record<Exclude<AgentStopReason, 'error'>, AcpStopReason> = {
  end: 'end_turn',
  maxIterations: 'max_turn_requests',
  cancelled: 'cancelled',
};

const TOOL_KIND: Record<string, AcpToolKind> = {
  read: 'read',
  write: 'edit',
  edit: 'edit',
  bash: 'execute',
  search: 'search',
  grep: 'search',
};

// ── Param validation (editor input is a trust boundary) ────────────────────

const initializeSchema = z.object({ protocolVersion: z.number().int().nonnegative() });
const newSessionSchema = z.object({ cwd: z.string().min(1), mcpServers: z.array(z.unknown()) });
const loadSessionSchema = newSessionSchema.extend({ sessionId: z.string().min(1) });
const promptSchema = z.object({
  sessionId: z.string().min(1),
  prompt: z.array(z.looseObject({ type: z.string() })),
});
const cancelSchema = z.object({ sessionId: z.string().min(1) });
const permissionResultSchema = z.object({
  outcome: z.union([
    z.object({ outcome: z.literal('selected'), optionId: z.string() }),
    z.object({ outcome: z.literal('cancelled') }),
  ]),
});

function parse<T>(schema: z.ZodType<T>, params: unknown): T {
  const result = schema.safeParse(params);
  if (!result.success) throw new RpcError(JSON_RPC.INVALID_PARAMS, `Invalid params: ${result.error.message}`);
  return result.data;
}

/** `cwd` must be an absolute, existing directory (it becomes the sandbox root). */
function checkCwd(cwd: string): void {
  if (!isAbsolute(cwd)) throw new RpcError(JSON_RPC.INVALID_PARAMS, 'cwd must be an absolute path');
  let isDir = false;
  try {
    isDir = statSync(cwd).isDirectory();
  } catch {
    // fall through
  }
  if (!isDir) throw new RpcError(JSON_RPC.INVALID_PARAMS, `cwd is not a directory: ${cwd}`);
}

// ── Editor MCP servers (stdio) ─────────────────────────────────────────────

/** An ACP stdio MCP server entry (`mcpServers` in session/new and session/load). */
const stdioServerSchema = z.object({
  name: z.string().min(1),
  command: z.string().min(1),
  args: z.array(z.string()).default([]),
  env: z.array(z.object({ name: z.string(), value: z.string() })).default([]),
});
type StdioServer = z.infer<typeof stdioServerSchema>;

/** Validated stdio entries. HTTP/SSE entries (with a `type`) are skipped: we do not advertise mcpCapabilities. */
function stdioServers(entries: readonly unknown[]): StdioServer[] {
  return entries
    .filter((e) => {
      const type = (e as { type?: unknown } | null)?.type;
      return type === undefined || type === 'stdio';
    })
    .map((e) => parse(stdioServerSchema, e));
}

/** Env vars a server inherits from UAS. Everything else (provider keys, tokens) stays out. */
const MCP_BASE_ENV = [
  'PATH',
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'TMPDIR',
  'TEMP',
  'TMP',
  'SystemRoot',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
];

const MCP_TIMEOUT_MS = 10_000;

interface McpConnection {
  readonly client: McpClient;
  readonly child: ChildProcess;
  readonly tools: readonly Tool[];
}

/** One MCP tool as a UAS tool. The name is model-safe (`[A-Za-z0-9_-]{1,64}`). */
function mcpTool(server: string, tool: McpTool, client: McpClient): Tool {
  const name = `mcp__${server}__${tool.name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return {
    name,
    description: `[MCP ${server}] ${tool.description ?? ''}`.trim(), // optional in MCP
    parameters: { ...tool.inputSchema, type: 'object' } as ToolParameterSchema,
    operation: () => ({ kind: 'tool', target: name, action: 'execute' }),
    execute: (input) => client.callTool(tool.name, input),
  };
}

/**
 * Start one stdio server (no shell), handshake and list its tools. A server
 * that fails to start, exits, or does not answer in time is stopped and
 * skipped: one bad server must not block the session.
 */
async function connectMcp(server: StdioServer, cwd: string, timeoutMs: number): Promise<McpConnection | undefined> {
  const env: Record<string, string> = {};
  for (const key of MCP_BASE_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const { name, value } of server.env) env[name] = value;

  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(server.command, server.args, { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], shell: false });
  } catch {
    return undefined;
  }
  child.on('error', () => {}); // spawn failures (ENOENT) surface below as an early exit
  child.stdin.on('error', () => {}); // EPIPE after the server dies
  const client = createMcpClient(createStdioTransport(child.stdout, child.stdin), { name: 'uas' });
  let timer: NodeJS.Timeout | undefined;
  try {
    const tools = await Promise.race([
      client.listTools(),
      new Promise<never>((_, reject) => {
        child.once('error', reject);
        child.once('exit', () => reject(new Error('MCP server exited')));
        timer = setTimeout(() => reject(new Error('MCP server timed out')), timeoutMs);
      }),
    ]);
    child.once('exit', () => client.close()); // a later crash fails in-flight calls instead of hanging them
    return { client, child, tools: tools.map((t) => mcpTool(server.name, t, client)) };
  } catch {
    client.close();
    child.kill();
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

function closeMcp(connections: readonly McpConnection[]): void {
  for (const { client, child } of connections) {
    client.close();
    child.kill();
  }
}

/** Flatten an ACP prompt to the agent loop's task text. */
export function promptToText(blocks: readonly Record<string, unknown>[]): string {
  return blocks
    .map((b) => {
      if (b['type'] === 'text' && typeof b['text'] === 'string') return b['text'];
      if (b['type'] === 'resource_link' && typeof b['uri'] === 'string')
        return `[${String(b['name'] ?? b['uri'])}](${b['uri']})`;
      if (b['type'] === 'resource') {
        const r = b['resource'] as { uri?: unknown; text?: unknown } | undefined;
        if (typeof r?.text === 'string') return `<resource uri="${String(r.uri)}">\n${r.text}\n</resource>`;
        if (typeof r?.uri === 'string') return r.uri;
      }
      return `[unsupported ${String(b['type'])} content omitted]`;
    })
    .join('\n');
}

function toolTitle(name: string, input: Record<string, unknown>): string {
  const arg = input['path'] ?? input['command'] ?? input['pattern'];
  return (typeof arg === 'string' ? `${name} ${arg}` : name).slice(0, 120);
}

function text(t: string): AcpContentBlock {
  return { type: 'text', text: t };
}

// ── Sessions ───────────────────────────────────────────────────────────────

interface EditorSession {
  readonly acp: AcpSession;
  readonly sandbox: Sandbox;
  readonly permissions: PermissionChecker;
  readonly executor: ToolExecutor;
  /** The editor's MCP servers for this session (stopped when it closes). */
  readonly mcp: readonly McpConnection[];
  /** Ops the user chose "Always reject" for (never asked again). */
  readonly rejected: Set<string>;
  /** The running turn, if any. */
  abort?: AbortController | undefined;
  /** The tool call being executed (permission requests attach to it). */
  currentCall?: AcpToolCallFields | undefined;
  /** An "Allow once" approval to revoke after the current call. */
  revokeOnce?: Operation | undefined;
}

function opKey(op: Operation): string {
  return `${op.kind}:${op.action ?? ''}:${op.target}`;
}

/**
 * The UAS ACP agent for Zed. One instance per editor connection.
 */
export class ZedAcpAgent {
  private readonly rpc: JsonRpcClient;
  private readonly runtime: UasRuntime;
  private readonly options: ZedAcpAgentOptions;
  private readonly sessions = new Map<UasId, EditorSession>();
  private callSeq = 0;
  private closed = false;

  constructor(transport: McpTransport, options: ZedAcpAgentOptions) {
    this.runtime = options.runtime;
    this.options = options;
    this.rpc = new JsonRpcClient(transport, {
      request: (method, params) => this.handle(method, params),
      notification: (method, params) => {
        if (method === 'session/cancel') this.cancel(params);
      },
    });
  }

  private async handle(method: string, params: unknown): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'authenticate':
        return {}; // No auth methods are advertised; local stdio is the trust boundary.
      case 'session/new':
        return this.newSession(params);
      case 'session/load':
        return this.loadSession(params);
      case 'session/prompt':
        return this.prompt(params);
      default:
        throw new RpcError(JSON_RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private initialize(params: unknown): AcpInitializeResult {
    parse(initializeSchema, params);
    // We speak v1 only. Per the spec, answer with our version; a client that
    // cannot speak it disconnects. Advertise exactly what we do (see
    // tests/integration/interop/zed-capabilities.test.ts): embedded resources
    // are inlined; image/audio are not forwarded; MCP is stdio only (no
    // mcpCapabilities → http/sse unsupported).
    return {
      protocolVersion: ACP_PROTOCOL_VERSION,
      agentCapabilities: {
        loadSession: true,
        promptCapabilities: { image: false, audio: false, embeddedContext: true },
      },
      agentInfo: { name: this.options.name ?? 'uas', version: this.options.version ?? '0.1.0' },
      authMethods: [],
    };
  }

  private async newSession(params: unknown): Promise<AcpNewSessionResult> {
    const p = parse(newSessionSchema, params);
    const servers = stdioServers(p.mcpServers);
    checkCwd(p.cwd);
    const model = this.options.model ?? 'default';
    const stored = this.runtime.sessions.createSession({
      model,
      provenance: { agentId: this.options.agentId ?? 'zed-acp', model },
      metadata: { client: 'acp', cwd: p.cwd },
    });
    await this.open(stored.id, p.cwd, servers);
    return { sessionId: stored.id };
  }

  private async loadSession(params: unknown): Promise<Record<string, never>> {
    const p = parse(loadSessionSchema, params);
    const servers = stdioServers(p.mcpServers);
    checkCwd(p.cwd);
    const stored = this.runtime.sessions.getSession(p.sessionId);
    if (stored === undefined) throw new RpcError(JSON_RPC.INVALID_PARAMS, `Unknown session: ${p.sessionId}`);
    await this.open(stored.id, p.cwd, servers);
    this.replay(stored.id, stored.messages);
    return {};
  }

  /** Bind a session to the editor's project root with its own security boundary and MCP tools. */
  private async open(id: UasId, cwd: string, servers: readonly StdioServer[]): Promise<void> {
    const timeoutMs = this.options.mcpTimeoutMs ?? MCP_TIMEOUT_MS;
    const mcp = (await Promise.all(servers.map((s) => connectMcp(s, cwd, timeoutMs)))).filter(
      (c): c is McpConnection => c !== undefined
    );
    if (this.closed) {
      closeMcp(mcp);
      throw new RpcError(JSON_RPC.INTERNAL_ERROR, 'Agent closed');
    }
    // Built-ins first; an MCP tool never shadows a built-in or an earlier server's tool.
    const tools = new Map<string, Tool>(BUILTIN_TOOLS.map((t) => [t.name, t]));
    for (const tool of mcp.flatMap((c) => c.tools)) {
      if (!tools.has(tool.name)) tools.set(tool.name, tool);
    }

    const sandbox = new Sandbox({
      root: cwd,
      ...(this.options.sandboxBackend !== undefined ? { backend: this.options.sandboxBackend } : {}),
    });
    const permissions = runtimePolicy(cwd, this.runtime.config, this.options.permissions ?? editorPolicy());
    const session: EditorSession = {
      acp: new AcpSession(id),
      sandbox,
      permissions,
      mcp,
      rejected: new Set(),
      executor: new ToolExecutor({
        root: cwd,
        sandbox,
        permissions,
        tools: [...tools.values()],
        approver: (op) => this.askEditor(session, op),
      }),
    };
    session.acp.transition('active');
    const previous = this.sessions.get(id);
    previous?.abort?.abort();
    if (previous !== undefined) closeMcp(previous.mcp);
    this.sessions.set(id, session);
  }

  /** Stream a stored conversation back to the editor (session/load). */
  private replay(id: UasId, messages: readonly ChatMessage[]): void {
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'text' && block.text !== '') {
          const sessionUpdate = message.role === 'user' ? 'user_message_chunk' : 'agent_message_chunk';
          this.update(id, { sessionUpdate, content: text(block.text) });
        } else if (block.type === 'toolCall') {
          this.update(id, {
            sessionUpdate: 'tool_call',
            toolCallId: block.id,
            title: toolTitle(block.name, block.input),
            kind: TOOL_KIND[block.name] ?? 'other',
            status: 'pending',
            rawInput: block.input,
          });
        } else if (block.type === 'toolResult') {
          this.update(id, {
            sessionUpdate: 'tool_call_update',
            toolCallId: block.toolCallId,
            status: block.isError === true ? 'failed' : 'completed',
            content: [{ type: 'content', content: text(block.content) }],
          });
        }
      }
    }
  }

  private async prompt(params: unknown): Promise<AcpPromptResult> {
    const p = parse(promptSchema, params);
    const session = this.sessions.get(p.sessionId);
    if (session === undefined) throw new RpcError(JSON_RPC.INVALID_PARAMS, `Unknown session: ${p.sessionId}`);
    if (session.abort !== undefined)
      throw new RpcError(JSON_RPC.INVALID_REQUEST, 'A prompt is already running for this session');
    const task = promptToText(p.prompt);
    if (task.trim() === '') throw new RpcError(JSON_RPC.INVALID_PARAMS, 'Empty prompt');

    const abort = new AbortController();
    session.abort = abort;
    try {
      const result = await this.runtime.runTask({
        task,
        sessionId: p.sessionId,
        model: this.options.model,
        maxIterations: this.options.maxIterations,
        executor: this.reportingExecutor(session),
        signal: abort.signal,
        onEvent: (event) => {
          if (event.type === 'iteration' && event.text !== '')
            this.update(p.sessionId, { sessionUpdate: 'agent_message_chunk', content: text(event.text) });
        },
      });
      if (abort.signal.aborted) return { stopReason: 'cancelled' };
      if (result.stopReason === 'error')
        throw new RpcError(JSON_RPC.INTERNAL_ERROR, result.error ?? 'Agent loop failed');
      return { stopReason: STOP_REASON[result.stopReason] };
    } finally {
      session.abort = undefined;
    }
  }

  private cancel(params: unknown): void {
    const p = cancelSchema.safeParse(params);
    if (p.success) this.sessions.get(p.data.sessionId)?.abort?.abort();
  }

  /**
   * Wrap the session executor so every tool call is visible in the editor:
   * `tool_call` (pending) → optional permission round-trip → `tool_call_update`
   * (completed/failed) with output text and, for file edits, a diff.
   */
  private reportingExecutor(session: EditorSession): Executor {
    const id = session.acp.id;
    return {
      definitions: () => session.executor.definitions(),
      execute: async (name, input, signal): Promise<ToolResult> => {
        const toolCallId = `call_${++this.callSeq}`;
        const path = typeof input['path'] === 'string' ? input['path'] : undefined;
        const abs = path !== undefined ? this.scopedPath(session, path) : undefined;
        const call: AcpToolCallFields = {
          toolCallId,
          title: toolTitle(name, input),
          kind: TOOL_KIND[name] ?? 'other',
          rawInput: input,
          ...(abs !== undefined ? { locations: [{ path: abs }] } : {}),
        };
        this.update(id, { ...call, sessionUpdate: 'tool_call', title: call.title ?? name, status: 'pending' });

        // Diff capture: read the file before an edit, but only when SG-001
        // allows reading it and the path is inside the sandbox root.
        const diffable =
          (name === 'write' || name === 'edit') &&
          abs !== undefined &&
          session.permissions.evaluate({ kind: 'file', target: path ?? '', action: 'read' }).decision === 'allow';
        const before = diffable ? await readFile(abs, 'utf8').catch(() => null) : null;

        session.currentCall = call;
        let result: ToolResult;
        try {
          result = await session.executor.execute(name, input, signal);
        } finally {
          session.currentCall = undefined;
          if (session.revokeOnce !== undefined) {
            const op = session.revokeOnce;
            session.permissions.revoke(op.kind, op.target, op.action);
            session.revokeOnce = undefined;
          }
        }

        const content: AcpToolCallContent[] = [];
        if (result.ok && diffable) {
          const after = name === 'write' ? String(input['content']) : await readFile(abs, 'utf8').catch(() => null);
          if (after !== null) content.push({ type: 'diff', path: abs, oldText: before, newText: after });
        }
        content.push({
          type: 'content',
          content: text(result.ok ? result.output : `Error: ${result.error ?? 'unknown'}`),
        });
        this.update(id, {
          sessionUpdate: 'tool_call_update',
          toolCallId,
          status: result.ok ? 'completed' : 'failed',
          content,
          rawOutput: result,
        });
        return result;
      },
    };
  }

  /** Absolute sandbox-scoped path, or undefined when it escapes the root. */
  private scopedPath(session: EditorSession, path: string): string | undefined {
    try {
      return session.sandbox.resolveWithinRoot(path);
    } catch {
      return undefined;
    }
  }

  /**
   * SG-001 `approval-required` → ask the editor. Fails closed on any error,
   * malformed reply, unknown option, cancellation, or a cancelled turn.
   */
  private async askEditor(session: EditorSession, op: Operation): Promise<boolean> {
    if (session.rejected.has(opKey(op)) || session.abort?.signal.aborted === true) return false;
    const toolCall = session.currentCall ?? {
      toolCallId: `perm_${++this.callSeq}`,
      title: `${op.action ?? op.kind} ${op.target}`,
    };
    let reply: unknown;
    try {
      reply = await this.rpc.request('session/request_permission', {
        sessionId: session.acp.id,
        toolCall,
        options: PERMISSION_OPTIONS,
      });
    } catch {
      return false;
    }
    const parsed = permissionResultSchema.safeParse(reply);
    if (!parsed.success || parsed.data.outcome.outcome !== 'selected') return false;
    switch (parsed.data.outcome.optionId) {
      case 'allow_once':
        session.revokeOnce = op; // executor records the approval; revoked after this call
        return true;
      case 'allow_always':
        return true; // approval persists in this session's engine for this exact op
      case 'reject_always':
        session.rejected.add(opKey(op));
        return false;
      default:
        return false;
    }
  }

  /** Send a `session/update` notification (only while the session is active). */
  private update(sessionId: UasId, update: AcpSessionUpdate): void {
    if (this.sessions.get(sessionId)?.acp.state !== 'active') return;
    this.rpc.notify('session/update', { sessionId, update });
  }

  /** Close every session, its MCP servers and the connection (fails in-flight permission requests closed). */
  close(): void {
    this.closed = true;
    for (const session of this.sessions.values()) {
      session.abort?.abort();
      session.acp.transition('closed');
      closeMcp(session.mcp);
    }
    this.sessions.clear();
    this.rpc.close();
  }
}

/** Create a Zed ACP agent over a transport (stdio in production, in-memory in tests). */
export function createZedAcpAgent(transport: McpTransport, options: ZedAcpAgentOptions): ZedAcpAgent {
  return new ZedAcpAgent(transport, options);
}
