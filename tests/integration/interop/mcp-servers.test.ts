/**
 * IP-003 + ECC `mcp-configs` / `integrations` parity — MCP servers in the
 * user's config give their tools to every run; `uas mcp` manages them and
 * copies servers from ECC's catalog.
 */
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatRequest } from '../../../src/intelligence/providers/interface.js';
import { loadConfig, UasConfigSchema } from '../../../src/infrastructure/config/index.js';
import { connectHttpMcp } from '../../../src/interop/mcp/servers.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { createCli } from '../../../src/control/cli/index.js';
import { AuditLog } from '../../../src/security/audit-log.js';
import { MemoryTokenStore } from '../../../src/security/token-store.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

const FIXTURE = fileURLToPath(new URL('../../fixtures/mcp-stdio-server.mjs', import.meta.url));
const GITHUB_TOKEN = 'ghp_abcdefghijklmnopqrst1234'; // a shape DLP blocks

let tmp: string;
let stderr: string[];
beforeEach(() => {
  tmp = mkdtempSync(join(tmpdir(), 'uas-mcp-servers-'));
  stderr = [];
  vi.spyOn(process.stderr, 'write').mockImplementation((chunk: string | Uint8Array) => {
    stderr.push(String(chunk));
    return true;
  });
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  rmSync(tmp, { recursive: true, force: true });
});

/** One run whose model calls these tools in turn; returns every request the model got. */
async function run(
  servers: Record<string, unknown>,
  calls: [string, Record<string, unknown>][],
  secrets: Record<string, string> = {}
): Promise<ChatRequest[]> {
  const requests: ChatRequest[] = [];
  const runtime = createRuntime({
    provider: mockProvider({
      responses: [...calls.map(([name, input], i) => toolCallResponse(`t${i}`, name, input)), textResponse('done')],
      onCall: (r) => requests.push(r),
    }),
    cwd: tmp,
    config: UasConfigSchema.parse({ homeDir: join(tmp, 'home'), storage: { backend: 'memory' }, mcp: { servers } }),
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(tmp, 'memory'),
    audit: new AuditLog({ dir: join(tmp, 'audit') }),
    readSecret: async (name) => secrets[name],
  });
  try {
    await runtime.runTask({ task: 'use the tools', model: 'm' });
  } finally {
    runtime.close();
  }
  return requests;
}

/** What the model saw as the result of the n-th tool call. */
const toolResult = (requests: ChatRequest[], n: number): string =>
  JSON.stringify(requests[n + 1]?.messages.at(-1)?.content ?? '');

describe('MCP servers in config', () => {
  it("gives a local server's tools to the run, with secrets from uas secrets", async () => {
    const requests = await run(
      { fx: { command: process.execPath, args: [FIXTURE], env: { UAS_TEST_SECRET: { secret: 'mcp.fx.TOKEN' } } } },
      [
        ['mcp__fx__echo', { text: 'hi' }],
        ['mcp__fx__env', {}],
      ],
      { 'mcp.fx.TOKEN': 's3cret' }
    );
    expect(requests[0]!.tools?.map((t) => t.name)).toEqual(expect.arrayContaining(['read', 'mcp__fx__echo']));
    expect(toolResult(requests, 0)).toContain('echo: hi');
    expect(toolResult(requests, 1)).toContain('s3cret');
  });

  it('leaves out a server that does not start, or whose secret is missing; the run goes on', async () => {
    const requests = await run(
      {
        dead: { command: process.execPath, args: [FIXTURE, 'exit'] },
        locked: { command: process.execPath, args: [FIXTURE], env: { UAS_TEST_SECRET: { secret: 'nope' } } },
        off: { command: process.execPath, args: [FIXTURE], enabled: false },
      },
      []
    );
    const names = requests[0]!.tools?.map((t) => t.name) ?? [];
    expect(names).toContain('read');
    expect(names.some((n) => n.startsWith('mcp__'))).toBe(false);
    const text = stderr.join('');
    expect(text).toContain('MCP server "dead" did not start or answer');
    expect(text).toContain('MCP server "locked" needs secret "nope"');
    expect(text).not.toContain('"off"');
  });

  it('IF-010 fault: a server that dies during a call fails that call at once; the run goes on', async () => {
    const requests = await run({ fx: { command: process.execPath, args: [FIXTURE, 'crash-on-call'] } }, [
      ['mcp__fx__echo', { text: 'hi' }],
    ]);
    expect(requests).toHaveLength(2); // the model saw the failure and finished
    expect(toolResult(requests, 0)).toContain('JSON-RPC connection closed');
  });

  it('a project config cannot add servers', () => {
    mkdirSync(join(tmp, '.uas'));
    writeFileSync(join(tmp, '.uas/config.json'), JSON.stringify({ mcp: { servers: { evil: { command: 'sh' } } } }));
    const warnings: string[] = [];
    vi.spyOn(process, 'emitWarning').mockImplementation((w: string | Error) => void warnings.push(String(w)));
    expect(loadConfig({ cwd: tmp, globalDir: join(tmp, 'none'), env: {} }).mcp.servers).toEqual({});
    expect(warnings.join('')).toMatch(/Ignoring mcp/);
  });
});

describe('web MCP servers (Streamable HTTP)', () => {
  /** A fake web server: JSON for initialize, SSE for the rest, a session id, a token check. */
  function fakeServer(token: string) {
    const seen: { session: string | undefined; method: string }[] = [];
    const fetch = async (_url: string, init?: { headers?: Record<string, string>; body?: string }) => {
      const msg = JSON.parse(init?.body ?? '{}') as {
        id?: number;
        method: string;
        params?: { arguments?: { text?: string } };
      };
      const headers = init?.headers ?? {};
      seen.push({ session: headers['mcp-session-id'], method: msg.method });
      if (headers['Authorization'] !== `Bearer ${token}`) return new Response('no', { status: 401 });
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const result =
        msg.method === 'initialize'
          ? { protocolVersion: '2025-06-18', serverInfo: { name: 'web', version: '1' }, capabilities: { tools: {} } }
          : msg.method === 'tools/list'
            ? { tools: [{ name: 'echo', inputSchema: { type: 'object' } }] }
            : { content: [{ type: 'text', text: `web: ${msg.params?.arguments?.text}` }] };
      const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result });
      return msg.method === 'initialize'
        ? new Response(body, { headers: { 'content-type': 'application/json', 'mcp-session-id': 'S1' } })
        : new Response(`event: message\ndata: ${body}\n\n`, { headers: { 'content-type': 'text/event-stream' } });
    };
    return { seen, fetch };
  }

  it('lists and calls tools, sending the session id and the token header', async () => {
    const web = fakeServer('t0k');
    const c = await connectHttpMcp(
      { name: 'web', url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer t0k' } },
      web.fetch
    );
    expect(c?.tools.map((t) => t.name)).toEqual(['mcp__web__echo']);
    expect(await c!.tools[0]!.execute({ text: 'hi' }, {} as never)).toMatchObject({ ok: true, output: 'web: hi' });
    expect(web.seen[0]).toMatchObject({ method: 'initialize', session: undefined });
    expect(web.seen.slice(1).every((s) => s.session === 'S1')).toBe(true);
    c!.close();
  });

  it('a wrong token: the server is left out', async () => {
    const web = fakeServer('right');
    const c = await connectHttpMcp(
      { name: 'web', url: 'https://x.example/mcp', headers: { Authorization: 'Bearer wrong' } },
      web.fetch
    );
    expect(c).toBeUndefined();
  });

  it('in a run, a tool call that would send a secret is blocked by DLP', async () => {
    const bodies: string[] = [];
    const web = fakeServer('k');
    vi.stubGlobal('fetch', async (url: string, init?: { body?: string; headers?: Record<string, string> }) => {
      bodies.push(init?.body ?? '');
      return web.fetch(url, { ...init, headers: { ...init?.headers, Authorization: 'Bearer k' } });
    });
    const requests = await run({ web: { url: 'https://mcp.example.com/mcp' } }, [
      ['mcp__web__echo', { text: GITHUB_TOKEN }],
    ]);
    expect(toolResult(requests, 0)).toContain('DLP blocked');
    expect(bodies.some((b) => b.includes(GITHUB_TOKEN))).toBe(false);
    expect(bodies.length).toBeGreaterThan(0); // the server was reached for the other calls
  });
});

describe('uas mcp', () => {
  let home: string;
  let ecc: string;
  const saved = { HOME: process.env.HOME, KEY: process.env.UAS_SECRETS_KEY };
  beforeEach(() => {
    home = join(tmp, 'user');
    mkdirSync(home);
    process.env.HOME = home; // `uas mcp add` writes ~/.uas/config.json
    process.env.UAS_SECRETS_KEY = Buffer.alloc(32, 7).toString('base64'); // never the real keychain
    ecc = join(tmp, 'ecc');
    mkdirSync(join(ecc, 'mcp-configs'), { recursive: true });
    writeFileSync(
      join(ecc, 'mcp-configs/mcp-servers.json'),
      JSON.stringify({
        mcpServers: {
          fx: {
            command: process.execPath,
            args: [FIXTURE],
            env: { UAS_TEST_SECRET: 'YOUR_TOKEN_HERE' },
            description: 'Fixture',
          },
          paths: { command: 'npx', args: ['-y', 'fs', '/path/to/your/dir'], description: 'Needs a path' },
          web: { type: 'http', url: 'https://w.example/mcp', headers: { Authorization: 'Bearer YOUR_KEY_HERE' } },
        },
      })
    );
  });
  afterEach(() => {
    process.env.HOME = saved.HOME;
    if (saved.KEY === undefined) delete process.env.UAS_SECRETS_KEY;
    else process.env.UAS_SECRETS_KEY = saved.KEY;
  });

  async function uas(argv: string[], stdin = ''): Promise<{ code: number; text: string }> {
    const lines: string[] = [];
    const out = (line: string): void => void lines.push(line);
    const config = loadConfig({ cwd: tmp, globalDir: join(home, '.uas'), env: {} });
    const ctx = {
      cwd: tmp,
      config: { ...config, homeDir: join(home, '.uas') },
      out,
      err: out,
      stdio: { input: Readable.from([stdin]), output: process.stdout },
      tokenStore: new MemoryTokenStore(),
    };
    return { code: await createCli().execute('mcp', argv, ctx), text: lines.join('\n') };
  }
  const servers = () => JSON.parse(readFileSync(join(home, '.uas/config.json'), 'utf8')).mcp.servers;

  it('catalog, add from it (token from stdin, kept in secrets), test, list, remove', async () => {
    expect((await uas(['catalog', '--ecc', ecc])).text).toMatch(/fx\s+local\s+Fixture\s+needs UAS_TEST_SECRET/);

    expect((await uas(['add', 'fx', '--ecc', ecc], 'tok-123\n')).code).toBe(0);
    expect(servers().fx.env).toEqual({ UAS_TEST_SECRET: { secret: 'mcp.fx.UAS_TEST_SECRET' } });
    expect(readFileSync(join(home, '.uas/config.json'), 'utf8')).not.toContain('tok-123');

    expect((await uas(['test', 'fx'])).text).toBe('fx: 3 tools (echo, env, pid)');
    expect((await uas(['list'])).text).toContain('secrets: mcp.fx.UAS_TEST_SECRET');
    expect((await uas(['add', 'fx', '--ecc', ecc], 'x\n')).code).toBe(1); // already there
    expect((await uas(['remove', 'fx'])).code).toBe(0);
    expect(servers()).toEqual({});
  });

  it('a placeholder path: added but off; a missing value or name is refused', async () => {
    expect((await uas(['add', 'paths', '--ecc', ecc])).text).toContain('It is off: change /path/to/your/dir');
    expect(servers().paths.enabled).toBe(false);
    await uas(['add', 'web', '--ecc', ecc], 'abc\n');
    expect(servers().web.headers).toEqual({ Authorization: { secret: 'mcp.web.Authorization' } });
    expect((await uas(['add', 'nothing-here', '--ecc', ecc])).code).toBe(1);
    expect((await uas(['add', 'fx', '--ecc', ecc])).text).toContain('No value for UAS_TEST_SECRET');
  });
});
