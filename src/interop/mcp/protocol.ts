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
import { createInterface } from 'node:readline';
import type { Readable, Writable } from 'node:stream';
import type { UasId } from '../../types/index.js';

/**
 * The MCP versions the server speaks, oldest first. 2025-03-26 is left out: only
 * that version lets a client send several messages as one JSON array.
 */
export const MCP_PROTOCOL_VERSIONS = ['2024-11-05', '2025-06-18', '2025-11-25'] as const;

/** The MCP version the client asks for. */
export const MCP_PROTOCOL_VERSION = MCP_PROTOCOL_VERSIONS[0];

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

/** An error a request handler throws to return a specific JSON-RPC error code. */
export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string
  ) {
    super(message);
  }
}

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

/**
 * Newline-delimited JSON-RPC over a byte stream pair (stdio). This is the
 * framing both MCP stdio servers and ACP agents use: one JSON message per line
 * (JSON.stringify escapes embedded newlines). An unparseable line gets a
 * JSON-RPC parse error back instead of being dropped silently. `closed`
 * resolves when the input ends (the peer went away).
 */
export function createStdioTransport(
  input: Readable,
  output: Writable
): McpTransport & { readonly closed: Promise<void> } {
  let handler: ((m: JsonRpcMessage) => void) | undefined;
  const lines = createInterface({ input, crlfDelay: Infinity });
  const closed = new Promise<void>((resolveClosed) => lines.once('close', () => resolveClosed()));
  lines.on('line', (line) => {
    if (line.trim() === '') return;
    let message: unknown;
    try {
      message = JSON.parse(line);
    } catch {
      output.write(
        JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: JSON_RPC.PARSE_ERROR, message: 'Parse error' } }) +
          '\n'
      );
      return;
    }
    handler?.(message as JsonRpcMessage);
  });
  return {
    closed,
    send: (m) => {
      output.write(JSON.stringify(m) + '\n');
    },
    onMessage: (h) => {
      handler = h;
    },
    close: () => {
      lines.close();
    },
  };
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
