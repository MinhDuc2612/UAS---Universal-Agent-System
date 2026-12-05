/**
 * UAS — MCP client (IP-003).
 *
 * Consumes tools from any MCP server. The client performs the `initialize`
 * handshake, lists the server's tools, and calls them by name. Tool results are
 * surfaced as `ToolResult`-shaped values so they can be fed straight back into
 * the UAS agent loop as `toolResult` content blocks.
 *
 * The transport is injectable (in-memory for tests, stdio for real servers).
 */
import type { ToolResult } from '../../runtime/tool-executor.js';
import { JSON_RPC, type McpInitializeResult, type McpTool, type McpToolResult, type McpTransport } from './protocol.js';
import { JsonRpcClient } from './server.js';

export interface McpClientOptions {
  /** Client name reported in `initialize`. */
  readonly name?: string;
  /** Client version reported in `initialize`. */
  readonly version?: string;
}

/**
 * The UAS MCP client.
 */
export class McpClient {
  private readonly rpc: JsonRpcClient;
  private readonly name: string;
  private readonly version: string;
  private initialized = false;
  private info: McpInitializeResult | undefined;

  constructor(transport: McpTransport, options: McpClientOptions = {}) {
    this.rpc = new JsonRpcClient(transport);
    this.name = options.name ?? 'uas-client';
    this.version = options.version ?? '0.1.0';
  }

  /** Perform the `initialize` handshake. Must be called before other methods. */
  async initialize(): Promise<McpInitializeResult> {
    const result = await this.rpc.request<McpInitializeResult>('initialize', {
      protocolVersion: '2024-11-05',
      clientInfo: { name: this.name, version: this.version },
      capabilities: {},
    });
    this.info = result;
    this.initialized = true;
    this.rpc.notify('notifications/initialized');
    return result;
  }

  /** The server's tools. Initializes on demand. */
  async listTools(): Promise<McpTool[]> {
    if (!this.initialized) await this.initialize();
    const result = await this.rpc.request<{ tools: McpTool[] }>('tools/list', {});
    return result.tools;
  }

  /**
   * Call a tool on the server. Returns a `ToolResult`-shaped value so the
   * result can be fed back into the agent loop.
   */
  async callTool(name: string, input: Record<string, unknown> = {}): Promise<ToolResult> {
    if (!this.initialized) await this.initialize();
    let result: McpToolResult;
    try {
      result = await this.rpc.request<McpToolResult>('tools/call', { name, arguments: input });
    } catch (err) {
      return { ok: false, output: '', error: `MCP tool call failed: ${String(err)}` };
    }
    const text = result.content.map((c) => c.text).join('\n');
    if (result.isError === true) {
      return { ok: false, output: '', error: text || 'tool error' };
    }
    return { ok: true, output: text };
  }

  /** The server info from the handshake (undefined before `initialize`). */
  get serverInfo(): McpInitializeResult | undefined {
    return this.info;
  }

  close(): void {
    this.rpc.close();
  }
}

/** Create an MCP client over a transport. */
export function createMcpClient(transport: McpTransport, options?: McpClientOptions): McpClient {
  return new McpClient(transport, options);
}

// Re-export the JSON-RPC error codes for consumers building custom transports.
export { JSON_RPC };
