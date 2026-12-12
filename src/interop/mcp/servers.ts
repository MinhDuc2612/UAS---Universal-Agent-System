/**
 * UAS — connect to MCP servers (IP-003, ECC `mcp-configs` parity).
 *
 * Two kinds of server: a local program over stdin/stdout, and a web server over
 * MCP Streamable HTTP. Each server's tools become UAS tools named
 * `mcp__<server>__<tool>`, so the normal permission rules, approvals, hooks and
 * traces apply to them. A server that does not start or answer is skipped:
 * one bad server never blocks a run.
 *
 * Used by the Zed agent (servers the editor sends) and by the runtime (servers
 * in `mcp.servers` of the user's own config).
 */
import { spawn, type ChildProcessByStdio } from 'node:child_process';
import type { Readable, Writable } from 'node:stream';
import type { ToolParameterSchema } from '../../intelligence/providers/interface.js';
import type { FetchFn } from '../../intelligence/providers/http.js';
import type { Tool } from '../../runtime/tool-executor.js';
import { createMcpClient, type McpClient } from './client.js';
import { createStdioTransport, type JsonRpcMessage, type McpTool, type McpTransport } from './protocol.js';

/** A local program that speaks MCP on stdin/stdout. */
export interface StdioServer {
  readonly name: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly env: readonly { readonly name: string; readonly value: string }[];
}

/** A web server that speaks MCP Streamable HTTP. */
export interface HttpServer {
  readonly name: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface McpConnection {
  readonly name: string;
  readonly client: McpClient;
  readonly tools: readonly Tool[];
  close(): void;
}

/** Env vars a local server inherits from UAS. Everything else (provider keys, tokens) stays out. */
export const MCP_BASE_ENV = [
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

export const MCP_TIMEOUT_MS = 10_000;

/** One MCP tool as a UAS tool. The name is model-safe (`[A-Za-z0-9_-]{1,64}`). */
export function mcpTool(server: string, tool: McpTool, client: McpClient): Tool {
  const name = `mcp__${server}__${tool.name}`.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
  return {
    name,
    description: `[MCP ${server}] ${tool.description ?? ''}`.trim(), // optional in MCP
    parameters: { ...tool.inputSchema, type: 'object' } as ToolParameterSchema,
    operation: () => ({ kind: 'tool', target: name, action: 'execute' }),
    execute: (input) => client.callTool(tool.name, input),
  };
}

function withTimeout<T>(work: Promise<T>, timeoutMs: number, stop?: (reject: (e: Error) => void) => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_, reject) => {
      stop?.(reject);
      timer = setTimeout(() => reject(new Error('MCP server timed out')), timeoutMs);
    }),
  ]).finally(() => clearTimeout(timer));
}

/**
 * Start one local server (no shell), handshake and list its tools. A server
 * that fails to start, exits, or does not answer in time is stopped and skipped.
 */
export async function connectMcp(
  server: StdioServer,
  cwd: string,
  timeoutMs = MCP_TIMEOUT_MS
): Promise<McpConnection | undefined> {
  const env: Record<string, string> = {};
  for (const key of MCP_BASE_ENV) {
    const value = process.env[key];
    if (value !== undefined) env[key] = value;
  }
  for (const { name, value } of server.env) env[name] = value;

  let child: ChildProcessByStdio<Writable, Readable, null>;
  try {
    child = spawn(server.command, [...server.args], { cwd, env, stdio: ['pipe', 'pipe', 'ignore'], shell: false });
  } catch {
    return undefined;
  }
  child.on('error', () => {}); // spawn failures (ENOENT) surface below as an early exit
  child.stdin.on('error', () => {}); // EPIPE after the server dies
  const client = createMcpClient(createStdioTransport(child.stdout, child.stdin), { name: 'uas' });
  const close = (): void => {
    client.close();
    child.kill();
  };
  try {
    const tools = await withTimeout(client.listTools(), timeoutMs, (reject) => {
      child.once('error', reject);
      child.once('exit', () => reject(new Error('MCP server exited')));
    });
    child.once('exit', () => client.close()); // a later crash fails in-flight calls instead of hanging them
    return { name: server.name, client, close, tools: tools.map((t) => mcpTool(server.name, t, client)) };
  } catch {
    close();
    return undefined;
  }
}

/** Messages in a response body: plain JSON, or the `data:` lines of an SSE stream. */
function responseMessages(contentType: string, body: string): JsonRpcMessage[] {
  if (!contentType.includes('text/event-stream')) {
    if (body.trim() === '') return [];
    const parsed = JSON.parse(body) as JsonRpcMessage | JsonRpcMessage[];
    return Array.isArray(parsed) ? parsed : [parsed];
  }
  // ponytail: reads the whole stream, then splits it; enough for request/response, not for server pushes.
  return body
    .split(/\r?\n\r?\n/)
    .map((event) =>
      event
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5).trimStart())
        .join('\n')
    )
    .filter((data) => data !== '')
    .map((data) => JSON.parse(data) as JsonRpcMessage);
}

/**
 * MCP Streamable HTTP, client side: each message is one POST; the answer comes
 * back as JSON or as an SSE stream. The session id from `initialize` is sent
 * on every later request.
 */
export function createHttpTransport(
  url: string,
  headers: Readonly<Record<string, string>>,
  fetch: FetchFn
): McpTransport {
  let handler: ((m: JsonRpcMessage) => void) | undefined;
  let session: string | undefined;
  let closed = false;
  return {
    async send(message) {
      if (closed) return;
      const res = await fetch(url, {
        method: 'POST',
        headers: {
          ...headers,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
          ...(session !== undefined ? { 'mcp-session-id': session } : {}),
        },
        body: JSON.stringify(message),
      }).catch((err: unknown) => {
        // guardedFetch throws plain { code, message } objects (residency, DLP): keep the reason.
        const reason = (err as { message?: unknown } | null)?.message;
        throw new Error(typeof reason === 'string' ? reason : String(err));
      });
      session = res.headers.get('mcp-session-id') ?? session;
      const body = await res.text();
      const id = (message as { id?: unknown }).id;
      if (!res.ok) {
        if (id !== undefined) {
          const reason = `HTTP ${res.status}${res.status === 401 ? ' (sign-in needed: add a token header)' : ''}`;
          handler?.({ jsonrpc: '2.0', id, error: { code: -32000, message: reason } } as JsonRpcMessage);
        }
        return;
      }
      for (const m of responseMessages(res.headers.get('content-type') ?? '', body)) handler?.(m);
    },
    onMessage(h) {
      handler = h;
    },
    close() {
      closed = true;
    },
  };
}

/** Handshake with one web server and list its tools; skipped when it does not answer. */
export async function connectHttpMcp(
  server: HttpServer,
  fetch: FetchFn,
  timeoutMs = MCP_TIMEOUT_MS
): Promise<McpConnection | undefined> {
  const client = createMcpClient(createHttpTransport(server.url, server.headers, fetch), { name: 'uas' });
  try {
    const tools = await withTimeout(client.listTools(), timeoutMs);
    return {
      name: server.name,
      client,
      close: () => client.close(),
      tools: tools.map((t) => mcpTool(server.name, t, client)),
    };
  } catch {
    client.close();
    return undefined;
  }
}

export function closeMcp(connections: readonly McpConnection[]): void {
  for (const c of connections) c.close();
}
