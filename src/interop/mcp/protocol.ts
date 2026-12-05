/**
 * UAS — MCP protocol core (IP-003).
 *
 * A minimal, dependency-free Model Context Protocol layer over JSON-RPC 2.0.
 * MCP lets UAS act as a **server** (expose its tools to any MCP client) and as
 * a **client** (consume tools from any MCP server).
 *
 * The transport is abstracted behind `McpTransport` (a duplex message channel)
 * so the client and server can be wired in-memory (tests), over stdio, or over
 * any other framing. Messages are validated plain data (no functions) so they
 * cross the wire cleanly.
 */
import type { UasId } from '../../types/index.js';

/** The MCP protocol version this implementation speaks. */
export const MCP_PROTOCOL_VERSION = '2024-11-05';

/** JSON-RPC 2.0 error object. */
export interface JsonRpcError {
  readonly code: number;
  readonly message: string;
  readonly data?: unknown;
}

/** A JSON-RPC 2.0 request (has an id). */
export interface JsonRpcRequest {
  readonly jsonrpc: '2.0';
  readonly id: UasId | number;
  readonly method: string;
  readonly params?: unknown;
}

/** A JSON-RPC 2.0 notification (no id). */
export interface JsonRpcNotification {
  readonly jsonrpc: '2.0';
  readonly method: string;
  readonly params?: unknown;
}

/** A JSON-RPC 2.0 response (has an id, result xor error). */
export interface JsonRpcResponse {
  readonly jsonrpc: '2.0';
  readonly id: UasId | number;
  readonly result?: unknown;
  readonly error?: JsonRpcError;
}

/** Any JSON-RPC 2.0 message. */
export type JsonRpcMessage = JsonRpcRequest | JsonRpcNotification | JsonRpcResponse;

/** Standard JSON-RPC 2.0 error codes. */
export const JSON_RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

/**
 * A duplex message channel. Each side `send`s a message to the peer and
 * `onMessage` is invoked for each message received. `close` tears it down.
 */
export interface McpTransport {
  send(message: JsonRpcMessage): void | Promise<void>;
  onMessage(handler: (message: JsonRpcMessage) => void): void;
  close(): void;
}

/**
 * An in-memory pair of transports wired together. `a` delivers to `b`'s
 * handler and vice-versa. Used to connect an MCP client and server in tests
 * and for same-process wiring.
 */
export class InMemoryTransportPair {
  readonly a: McpTransport;
  readonly b: McpTransport;

  constructor() {
    let handlerA: ((m: JsonRpcMessage) => void) | undefined;
    let handlerB: ((m: JsonRpcMessage) => void) | undefined;
    this.a = {
      send: (m) => {
        handlerB?.(m);
      },
      onMessage: (h) => {
        handlerA = h;
      },
      close: () => {
        handlerA = undefined;
        handlerB = undefined;
      },
    };
    this.b = {
      send: (m) => {
        handlerA?.(m);
      },
      onMessage: (h) => {
        handlerB = h;
      },
      close: () => {
        handlerA = undefined;
        handlerB = undefined;
      },
    };
  }
}

/** MCP `tools/list` result item. */
export interface McpTool {
  readonly name: string;
  readonly description: string;
  readonly inputSchema: Record<string, unknown>;
}

/** MCP `tools/call` result. */
export interface McpToolResult {
  readonly content: readonly { readonly type: 'text'; readonly text: string }[];
  readonly isError?: boolean;
}

/** MCP `initialize` result. */
export interface McpInitializeResult {
  readonly protocolVersion: string;
  readonly serverInfo: { readonly name: string; readonly version: string };
  readonly capabilities: { readonly tools: { readonly listChanged: boolean } };
}
