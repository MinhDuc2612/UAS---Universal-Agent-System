/**
 * UAS — MCP server (IP-003).
 *
 * Exposes UAS tools to any MCP client. The server wraps an `Executor` (the
 * RT-002 tool executor) and serves the standard MCP methods:
 *
 *   initialize              — handshake (protocol version + capabilities)
 *   tools/list              — the executor's tool definitions
 *   tools/call              — run a tool by name, returning its `ToolResult`
 *   notifications/cancelled — stop a running call
 *
 * A running tool can report progress, ask the user a question (elicitation, when
 * the client supports it) and read the client's project folder (roots).
 *
 * Tool calls flow through the executor's permission + sandbox boundary, so an
 * MCP client cannot bypass UAS security. The transport is injectable, so the
 * same server works in-memory (tests), over stdio, or over any channel.
 */
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { UasId } from '../../types/index.js';
import type { ToolDefinition } from '../../intelligence/providers/interface.js';
import type { ToolResult } from '../../runtime/tool-executor.js';
import {
  JSON_RPC,
  MCP_PROTOCOL_VERSIONS,
  RpcError,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type McpInitializeResult,
  type McpTool,
  type McpToolResult,
  type McpTransport,
} from './protocol.js';

/** What a running tool can do with the MCP client that called it. */
export interface McpCall {
  /** The client's name (`claude-code`, `codex-mcp-client`, ...). Not verified. */
  readonly client: string;
  /** Show what happens now. Does nothing when the client did not ask for progress. */
  progress(message: string): void;
  /** Ask the user to pick one choice; undefined = no answer. Absent when the client cannot ask. */
  ask?(message: string, choices: readonly string[]): Promise<string | undefined>;
  /** The project folder open in the client. Absent when the client does not tell. */
  root?(): Promise<string | undefined>;
}

/** The tools to serve. Every `Executor` is one. */
export interface McpTools {
  definitions(): ToolDefinition[];
  execute(name: string, input: Record<string, unknown>, signal: AbortSignal, call: McpCall): Promise<ToolResult>;
}

export interface McpServerOptions {
  /** The tool executor whose tools are exposed. */
  readonly executor: McpTools;
  /** Server name reported in `initialize`. */
  readonly name?: string;
  /** Server version reported in `initialize`. */
  readonly version?: string;
}

/** Form answer schema of one question: pick one of the choices. */
const choiceSchema = (choices: readonly string[]) => ({
  type: 'object',
  properties: { decision: { type: 'string', title: 'Decision', enum: choices } },
  required: ['decision'],
});

const initializeSchema = z.object({
  protocolVersion: z.string(),
  clientInfo: z.looseObject({ name: z.string() }).optional(),
  capabilities: z
    .looseObject({ elicitation: z.record(z.string(), z.unknown()).optional(), roots: z.unknown().optional() })
    .default({}),
});
const callSchema = z.object({
  name: z.string(),
  arguments: z.record(z.string(), z.unknown()).default({}),
  _meta: z.looseObject({ progressToken: z.union([z.string(), z.number()]).optional() }).optional(),
});
const answerSchema = z.object({ action: z.literal('accept'), content: z.object({ decision: z.string() }) });
const rootsSchema = z.object({ roots: z.array(z.looseObject({ uri: z.string() })) });

/** The UAS MCP server. Serves every client that opens with an `initialize` handshake. */
export class McpServer {
  private readonly rpc: JsonRpcClient;
  private readonly tools: McpTools;
  private readonly name: string;
  private readonly version: string;
  private readonly running = new Map<UasId | number, AbortController>();
  private client = { name: 'unknown', asks: false, roots: false };

  constructor(transport: McpTransport, options: McpServerOptions) {
    this.tools = options.executor;
    this.name = options.name ?? 'uas';
    this.version = options.version ?? '0.1.0';
    this.rpc = new JsonRpcClient(transport, {
      request: (method, params, id) => this.handle(method, params, id),
      notification: (method, params) => {
        if (method !== 'notifications/cancelled') return;
        const id = (params as { requestId?: UasId | number } | undefined)?.requestId;
        if (id !== undefined) this.running.get(id)?.abort();
      },
    });
  }

  private async handle(method: string, params: unknown, id: UasId | number): Promise<unknown> {
    switch (method) {
      case 'initialize':
        return this.initialize(params);
      case 'ping':
        return {};
      case 'tools/list':
        return { tools: this.listTools() };
      case 'tools/call':
        return this.callTool(params, id);
      default:
        // Also the answer to `server/discover` (MCP 2026-07-28): such a client then falls back to `initialize`.
        throw new RpcError(JSON_RPC.METHOD_NOT_FOUND, `Method not found: ${method}`);
    }
  }

  private initialize(params: unknown): McpInitializeResult {
    const p = initializeSchema.safeParse(params);
    if (!p.success) throw new RpcError(JSON_RPC.INVALID_PARAMS, `Invalid params: ${p.error.message}`);
    const asks = p.data.capabilities.elicitation;
    this.client = {
      name: p.data.clientInfo?.name ?? 'unknown',
      // `{}` means form questions (2025-06-18); later versions name the kinds they support.
      asks: asks !== undefined && ('form' in asks || Object.keys(asks).length === 0),
      roots: p.data.capabilities.roots !== undefined,
    };
    // The newest version we speak that is not newer than the client's.
    const version = MCP_PROTOCOL_VERSIONS.filter((v) => v <= p.data.protocolVersion).at(-1) ?? MCP_PROTOCOL_VERSIONS[0];
    return {
      protocolVersion: version,
      serverInfo: { name: this.name, version: this.version },
      capabilities: { tools: { listChanged: false } },
    };
  }

  private listTools(): McpTool[] {
    return this.tools.definitions().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters as unknown as Record<string, unknown>,
    }));
  }

  private async callTool(params: unknown, id: UasId | number): Promise<McpToolResult> {
    const p = callSchema.safeParse(params);
    if (!p.success) throw new RpcError(JSON_RPC.INVALID_PARAMS, `Invalid tools/call params: ${p.error.message}`);
    const abort = new AbortController();
    this.running.set(id, abort);
    try {
      const call = this.callContext(p.data._meta?.progressToken, abort.signal);
      const result = await this.tools.execute(p.data.name, p.data.arguments, abort.signal, call);
      return {
        content: [{ type: 'text', text: result.ok ? result.output : `Error: ${result.error ?? 'unknown'}` }],
        ...(result.ok ? {} : { isError: true }),
      };
    } finally {
      this.running.delete(id);
    }
  }

  private callContext(progressToken: string | number | undefined, signal: AbortSignal): McpCall {
    let progress = 0;
    return {
      client: this.client.name,
      progress: (message) => {
        if (progressToken === undefined || signal.aborted) return;
        this.rpc.notify('notifications/progress', { progressToken, progress: ++progress, message });
      },
      ...(this.client.asks ? { ask: (message, choices) => this.ask(message, choices, signal) } : {}),
      ...(this.client.roots ? { root: () => this.root() } : {}),
    };
  }

  /** One question to the user. Anything but a clear choice (decline, close, bad reply, cancelled call) is no answer. */
  private async ask(message: string, choices: readonly string[], signal: AbortSignal): Promise<string | undefined> {
    const cancelled = new Promise<undefined>((r) =>
      signal.addEventListener('abort', () => r(undefined), { once: true })
    );
    const reply = this.rpc
      .request('elicitation/create', { message, requestedSchema: choiceSchema(choices) })
      .catch(() => undefined);
    const answer = answerSchema.safeParse(await Promise.race([reply, cancelled]));
    return answer.success && choices.includes(answer.data.content.decision) ? answer.data.content.decision : undefined;
  }

  /** The client's first project folder. */
  private async root(): Promise<string | undefined> {
    const reply = rootsSchema.safeParse(await this.rpc.request('roots/list').catch(() => undefined));
    const uri = reply.success ? reply.data.roots.find((r) => r.uri.startsWith('file://'))?.uri : undefined;
    return uri === undefined ? undefined : fileURLToPath(uri);
  }

  /** Stop the running calls and close the transport. */
  close(): void {
    for (const abort of this.running.values()) abort.abort();
    this.rpc.close();
  }
}

/** Create an MCP server over a transport. */
export function createMcpServer(transport: McpTransport, options: McpServerOptions): McpServer {
  return new McpServer(transport, options);
}

/** Handlers for messages the peer *receives* (bidirectional JSON-RPC, e.g. ACP). */
export interface JsonRpcHandlers {
  /** Serve an incoming request. Throw `RpcError` for a typed JSON-RPC error. */
  readonly request?: (method: string, params: unknown, id: UasId | number) => Promise<unknown>;
  /** Handle an incoming notification. */
  readonly notification?: (method: string, params: unknown) => void;
}

/**
 * A JSON-RPC 2.0 peer over a transport. Sends requests and correlates their
 * responses by id; optionally serves incoming requests/notifications (ACP is
 * bidirectional: the agent also asks the editor for permission). Used by the
 * MCP client and the Zed ACP adapter.
 */
export class JsonRpcClient {
  private readonly transport: McpTransport;
  private readonly handlers: JsonRpcHandlers;
  private readonly pending = new Map<UasId | number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private nextId = 1;

  constructor(transport: McpTransport, handlers: JsonRpcHandlers = {}) {
    this.transport = transport;
    this.handlers = handlers;
    this.transport.onMessage((message) => {
      if ('method' in message) {
        if ('id' in message) void this.serve(message);
        else this.handlers.notification?.(message.method, message.params);
        return;
      }
      const entry = this.pending.get(message.id);
      if (entry === undefined) return;
      this.pending.delete(message.id);
      if (message.error !== undefined)
        entry.reject(new Error(`JSON-RPC error ${message.error.code}: ${message.error.message}`));
      else entry.resolve(message.result);
    });
  }

  private async serve(request: JsonRpcRequest): Promise<void> {
    let response: JsonRpcMessage;
    try {
      if (this.handlers.request === undefined)
        throw new RpcError(JSON_RPC.METHOD_NOT_FOUND, `Method not found: ${request.method}`);
      const result = await this.handlers.request(request.method, request.params, request.id);
      response = { jsonrpc: '2.0', id: request.id, result: result ?? null };
    } catch (err) {
      const code = err instanceof RpcError ? err.code : JSON_RPC.INTERNAL_ERROR;
      response = {
        jsonrpc: '2.0',
        id: request.id,
        error: { code, message: err instanceof Error ? err.message : String(err) },
      };
    }
    await this.transport.send(response);
  }

  /** Send a request and await its response. */
  request<T = unknown>(method: string, params?: unknown): Promise<T> {
    const id = this.nextId++;
    const message: JsonRpcRequest = { jsonrpc: '2.0', id, method, ...(params !== undefined ? { params } : {}) };
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      const sent = this.transport.send(message);
      if (sent instanceof Promise) sent.catch(reject);
    });
  }

  /** Send a notification (no response expected). */
  notify(method: string, params?: unknown): void {
    void this.transport.send({ jsonrpc: '2.0', method, ...(params !== undefined ? { params } : {}) });
  }

  /** Close the transport and fail every in-flight request (no hung awaits). */
  close(): void {
    for (const entry of this.pending.values()) entry.reject(new Error('JSON-RPC connection closed'));
    this.pending.clear();
    this.transport.close();
  }
}
