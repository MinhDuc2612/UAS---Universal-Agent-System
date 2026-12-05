/**
 * UAS — MCP server (IP-003).
 *
 * Exposes UAS tools to any MCP client. The server wraps an `Executor` (the
 * RT-002 tool executor) and serves the standard MCP methods:
 *
 *   initialize        — handshake (protocol version + capabilities)
 *   tools/list        — the executor's tool definitions
 *   tools/call        — run a tool by name, returning its `ToolResult`
 *
 * Tool calls flow through the executor's permission + sandbox boundary, so an
 * MCP client cannot bypass UAS security. The transport is injectable, so the
 * same server works in-memory (tests), over stdio, or over any channel.
 */
import type { UasId } from '../../types/index.js';
import type { Executor, ToolResult } from '../../runtime/tool-executor.js';
import {
  JSON_RPC,
  MCP_PROTOCOL_VERSION,
  RpcError,
  type JsonRpcMessage,
  type JsonRpcRequest,
  type McpInitializeResult,
  type McpTool,
  type McpToolResult,
  type McpTransport,
} from './protocol.js';

export interface McpServerOptions {
  /** The tool executor whose tools are exposed. */
  readonly executor: Executor;
  /** Server name reported in `initialize`. */
  readonly name?: string;
  /** Server version reported in `initialize`. */
  readonly version?: string;
}

/**
 * The UAS MCP server.
 */
export class McpServer {
  private readonly transport: McpTransport;
  private readonly executor: Executor;
  private readonly name: string;
  private readonly version: string;

  constructor(transport: McpTransport, options: McpServerOptions) {
    this.transport = transport;
    this.executor = options.executor;
    this.name = options.name ?? 'uas';
    this.version = options.version ?? '0.1.0';
    this.transport.onMessage((message) => {
      void this.dispatch(message);
    });
  }

  /**
   * Call a method on a remote MCP server (client-side helper shared with the
   * server for symmetry). Not used by the server itself.
   */
  private async dispatch(message: JsonRpcMessage): Promise<void> {
    if (!this.isRequest(message)) {
      // Notifications and responses need no reply from the server.
      return;
    }
    const request = message;
    let result: unknown;
    let error: { code: number; message: string } | undefined;
    try {
      switch (request.method) {
        case 'initialize':
          result = this.initialize();
          break;
        case 'tools/list':
          result = { tools: this.listTools() };
          break;
        case 'tools/call': {
          const params = request.params as { name?: unknown; arguments?: Record<string, unknown> } | undefined;
          if (typeof params?.name !== 'string') {
            error = { code: JSON_RPC.INVALID_PARAMS, message: 'tools/call needs params.name' };
            break;
          }
          result = await this.callTool({
            name: params.name,
            ...(params.arguments ? { arguments: params.arguments } : {}),
          });
          break;
        }
        case 'notifications/initialized':
        case 'ping':
          result = {};
          break;
        default:
          error = { code: JSON_RPC.METHOD_NOT_FOUND, message: `Method not found: ${request.method}` };
      }
    } catch (err) {
      error = { code: JSON_RPC.INTERNAL_ERROR, message: String(err) };
    }
    const response: JsonRpcMessage = {
      jsonrpc: '2.0',
      id: request.id,
      ...(result !== undefined ? { result } : {}),
      ...(error !== undefined ? { error } : {}),
    };
    const sent = this.transport.send(response);
    if (sent instanceof Promise) await sent;
  }

  private initialize(): McpInitializeResult {
    return {
      protocolVersion: MCP_PROTOCOL_VERSION,
      serverInfo: { name: this.name, version: this.version },
      capabilities: { tools: { listChanged: false } },
    };
  }

  private listTools(): McpTool[] {
    return this.executor.definitions().map((t) => ({
      name: t.name,
      description: t.description,
      inputSchema: t.parameters as unknown as Record<string, unknown>,
    }));
  }

  private async callTool(params: { name: string; arguments?: Record<string, unknown> }): Promise<McpToolResult> {
    const result: ToolResult = await this.executor.execute(params.name, params.arguments ?? {});
    return {
      content: [{ type: 'text', text: result.ok ? result.output : `Error: ${result.error ?? 'unknown'}` }],
      ...(result.ok ? {} : { isError: true }),
    };
  }

  private isRequest(message: JsonRpcMessage): message is JsonRpcRequest {
    return 'method' in message && 'id' in message;
  }

  /** Close the transport. */
  close(): void {
    this.transport.close();
  }
}

/** Create an MCP server over a transport. */
export function createMcpServer(transport: McpTransport, options: McpServerOptions): McpServer {
  return new McpServer(transport, options);
}

/** Handlers for messages the peer *receives* (bidirectional JSON-RPC, e.g. ACP). */
export interface JsonRpcHandlers {
  /** Serve an incoming request. Throw `RpcError` for a typed JSON-RPC error. */
  readonly request?: (method: string, params: unknown) => Promise<unknown>;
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
      const result = await this.handlers.request(request.method, request.params);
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
