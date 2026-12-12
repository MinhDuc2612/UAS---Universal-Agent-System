/**
 * UAS — ACP v1 capability compliance for the Zed adapter (Phase 2 "Capability
 * testing": the per-harness adapter compliance matrix, IP-001 / IP-002).
 *
 * One test per capability row. What `initialize` advertises is what the
 * adapter does, both ways:
 *
 * - advertised → works: loadSession, text + resource_link (baseline),
 *   embeddedContext, image (IN-013), stdio `mcpServers` (ACP: "All Agents MUST support" stdio)
 * - not advertised → refused or never forwarded: audio, http/sse MCP,
 *   modes / model switching / session listing
 * - client capabilities: fs/* and terminal/* are never called (UAS does its own
 *   sandboxed I/O), so any client works, with or without them
 * - wire conformance: every session/update uses v1 kinds, tool kinds, statuses
 *
 * NO network, NO live keys, NO Zed — the inference engine is a mock and the MCP
 * server is a local fixture process (tests/fixtures/mcp-stdio-server.mjs).
 */
import { mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import type { InferenceEngine } from '../../../src/runtime/agent-loop.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage, type StorageBackend } from '../../../src/runtime/storage/index.js';
import { InMemoryTransportPair } from '../../../src/interop/mcp/protocol.js';
import { JsonRpcClient } from '../../../src/interop/mcp/server.js';
import { createZedAcpAgent, type ZedAcpAgent } from '../../../src/interop/adapters/zed.js';
import type { AcpContentBlock, AcpSessionNotification } from '../../../src/interop/acp.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

const FIXTURE = fileURLToPath(new URL('../../fixtures/mcp-stdio-server.mjs', import.meta.url));

// v1 values (https://agentclientprotocol.com/protocol/v1/schema; update kinds = the pinned set in acp.ts).
const UPDATE_KINDS = [
  'user_message_chunk',
  'agent_message_chunk',
  'agent_thought_chunk',
  'tool_call',
  'tool_call_update',
  'plan',
];
const TOOL_KINDS = ['read', 'edit', 'delete', 'move', 'search', 'execute', 'think', 'fetch', 'switch_mode', 'other'];
const TOOL_STATUSES = ['pending', 'in_progress', 'completed', 'failed'];
const STOP_REASONS = ['end_turn', 'max_tokens', 'max_turn_requests', 'refusal', 'cancelled'];
const ALL_CLIENT_CAPS = { fs: { readTextFile: true, writeTextFile: true }, terminal: true };

type Update = AcpSessionNotification['update'];

interface Client {
  readonly rpc: JsonRpcClient;
  readonly agent: ZedAcpAgent;
  readonly updates: Update[];
  /** Every agent → client request method, in order. */
  readonly calls: string[];
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

describe('ACP v1 capability compliance: Zed adapter', () => {
  let root: string;
  let storage: StorageBackend;
  let clients: Client[];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'uas-acp-cap-')));
    storage = createStorage({ backend: 'memory' });
    clients = [];
  });
  afterEach(async () => {
    for (const c of clients) c.agent.close();
    storage.close();
    await rm(root, { recursive: true, force: true });
  });

  /** A mocked editor that grants "Always allow" and serves nothing else. */
  function connect(provider: InferenceEngine = mockProvider({ responses: [] }), mcpTimeoutMs?: number): Client {
    const runtime = createRuntime({ provider, cwd: root, storage, memoryRoot: join(root, '.memory') });
    const pair = new InMemoryTransportPair();
    const agent = createZedAcpAgent(pair.b, { runtime, ...(mcpTimeoutMs !== undefined ? { mcpTimeoutMs } : {}) });
    const updates: Update[] = [];
    const calls: string[] = [];
    const rpc = new JsonRpcClient(pair.a, {
      request: async (method) => {
        calls.push(method);
        if (method === 'session/request_permission')
          return { outcome: { outcome: 'selected', optionId: 'allow_always' } };
        throw new Error(`client does not serve ${method}`);
      },
      notification: (method, params) => {
        if (method === 'session/update') updates.push((params as AcpSessionNotification).update);
      },
    });
    const client = { rpc, agent, updates, calls };
    clients.push(client);
    return client;
  }

  async function open(c: Client, mcpServers: unknown[] = [], clientCapabilities: object = {}): Promise<string> {
    await c.rpc.request('initialize', { protocolVersion: 1, clientCapabilities });
    return (await c.rpc.request<{ sessionId: string }>('session/new', { cwd: root, mcpServers })).sessionId;
  }

  const prompt = (c: Client, sessionId: string, blocks: AcpContentBlock[]) =>
    c.rpc.request<{ stopReason: string }>('session/prompt', { sessionId, prompt: blocks });

  function recording(responses: ChatResponse[] = [textResponse('done')]) {
    const requests: ChatRequest[] = [];
    return { requests, provider: mockProvider({ responses, onCall: (r) => requests.push(r) }) };
  }

  /** The output of the n-th finished tool call. */
  const toolOutput = (c: Client, n = 0): string =>
    (c.updates.filter((u) => u.sessionUpdate === 'tool_call_update')[n] as { rawOutput: { output: string } }).rawOutput
      .output;

  it('initialize advertises exactly what the adapter implements, whatever the client offers; no auth', async () => {
    const c = connect();
    for (const clientCapabilities of [{}, ALL_CLIENT_CAPS]) {
      const init = await c.rpc.request<Record<string, unknown>>('initialize', {
        protocolVersion: 1,
        clientCapabilities,
      });
      expect(init['protocolVersion']).toBe(1);
      // No mcpCapabilities → http/sse unsupported; stdio MCP is the baseline every agent supports.
      expect(init['agentCapabilities']).toEqual({
        loadSession: true,
        promptCapabilities: { image: true, audio: false, embeddedContext: true },
      });
      expect(init['authMethods']).toEqual([]);
    }
    // authMethods: [] → session/new works without `authenticate`.
    await expect(c.rpc.request('session/new', { cwd: root, mcpServers: [] })).resolves.toHaveProperty('sessionId');
  });

  it('loadSession: true → session/load is served', async () => {
    const c = connect();
    const id = await open(c);
    await expect(c.rpc.request('session/load', { sessionId: id, cwd: root, mcpServers: [] })).resolves.toEqual({});
  });

  it('text + resource_link (baseline) and embeddedContext resources reach the model', async () => {
    const { requests, provider } = recording();
    const c = connect(provider);
    const id = await open(c);
    const res = await prompt(c, id, [
      { type: 'text', text: 'explain these' },
      { type: 'resource_link', uri: 'file:///proj/a.ts', name: 'a.ts' },
      { type: 'resource', resource: { uri: 'file:///proj/b.ts', text: 'export const b = 2;', mimeType: 'text/plain' } },
    ]);
    expect(res.stopReason).toBe('end_turn');
    const sent = JSON.stringify(requests[0]!.messages);
    expect(sent).toContain('explain these');
    expect(sent).toContain('[a.ts](file:///proj/a.ts)');
    expect(sent).toContain('export const b = 2;');
  });

  it('image: true → the image goes to the model; audio: false → never forwarded', async () => {
    const { requests, provider } = recording();
    const c = connect(provider);
    const id = await open(c);
    await prompt(c, id, [
      { type: 'text', text: 'look' },
      { type: 'image', data: 'SU1BR0VEQVRB', mimeType: 'image/png' },
      { type: 'audio', data: 'QVVESU9EQVRB', mimeType: 'audio/wav' },
    ]);
    const sent = JSON.stringify(requests[0]!.messages);
    expect(requests[0]!.messages.at(-1)!.content).toContainEqual({
      type: 'image',
      url: 'data:image/png;base64,SU1BR0VEQVRB',
      mimeType: 'image/png',
    });
    expect(sent).not.toContain('QVVESU9EQVRB');
    expect(sent).not.toContain('[unsupported image content omitted]');
    expect(sent).toContain('[unsupported audio content omitted]');
  });

  it('client fs/* and terminal/* are never called, with or without the capability', async () => {
    await writeFile(join(root, 'in.txt'), 'data\n');
    for (const clientCapabilities of [{}, ALL_CLIENT_CAPS]) {
      const c = connect(
        mockProvider({
          responses: [
            toolCallResponse('t1', 'read', { path: 'in.txt' }),
            toolCallResponse('t2', 'write', { path: 'out.txt', content: 'x' }),
            toolCallResponse('t3', 'bash', { command: 'ls' }),
            textResponse('ok'),
          ],
        })
      );
      const id = await open(c, [], clientCapabilities);
      expect((await prompt(c, id, [{ type: 'text', text: 'go' }])).stopReason).toBe('end_turn');
      // Only the permission round-trip reaches the client; file I/O and commands stay in the UAS sandbox.
      expect(new Set(c.calls)).toEqual(new Set(['session/request_permission']));
    }
  });

  it('un-advertised methods → -32601 (no modes, no model switching, no session list)', async () => {
    const c = connect();
    await open(c);
    for (const method of ['session/set_mode', 'session/set_model', 'session/list', 'fs/read_text_file']) {
      await expect(c.rpc.request(method, {}), method).rejects.toThrow(/-32601/);
    }
  });

  it('every session/update uses v1 values; tool locations and diff paths are absolute', async () => {
    await writeFile(join(root, 'e.txt'), 'a\n');
    const c = connect(
      mockProvider({
        responses: [
          toolCallResponse('t1', 'read', { path: 'e.txt' }),
          toolCallResponse('t2', 'edit', { path: 'e.txt', oldText: 'a', newText: 'b' }),
          toolCallResponse('t3', 'no_such_tool', {}),
          textResponse('ok'),
        ],
      })
    );
    const id = await open(c);
    expect(STOP_REASONS).toContain((await prompt(c, id, [{ type: 'text', text: 'go' }])).stopReason);

    const tools = c.updates.filter((u) => u.sessionUpdate === 'tool_call' || u.sessionUpdate === 'tool_call_update');
    expect(c.updates.map((u) => u.sessionUpdate).every((k) => UPDATE_KINDS.includes(k))).toBe(true);
    expect(tools).toHaveLength(6);
    for (const u of tools as (Update & { kind?: string; status?: string })[]) {
      expect(u.kind === undefined || TOOL_KINDS.includes(u.kind), `kind ${u.kind}`).toBe(true);
      expect(u.status === undefined || TOOL_STATUSES.includes(u.status), `status ${u.status}`).toBe(true);
    }
    const paths = tools.flatMap((u) => [
      ...('locations' in u ? (u.locations ?? []).map((l) => l.path) : []),
      ...('content' in u ? (u.content ?? []).flatMap((item) => (item.type === 'diff' ? [item.path] : [])) : []),
    ]);
    expect(paths.length).toBeGreaterThan(0);
    expect(paths.every((p) => isAbsolute(p))).toBe(true);
  });

  describe('mcpServers: stdio (ACP: "All Agents MUST support")', () => {
    const server = (name: string, mode = 'ok', env: { name: string; value: string }[] = []) => ({
      name,
      command: process.execPath,
      args: [FIXTURE, mode],
      env,
    });

    it('server tools reach the model, ask the editor once (outside the sandbox), and run', async () => {
      const { requests, provider } = recording([
        toolCallResponse('t1', 'mcp__fx__echo', { text: 'hi' }),
        toolCallResponse('t2', 'mcp__fx__echo', { text: 'again' }),
        textResponse('ok'),
      ]);
      const c = connect(provider);
      const id = await open(c, [server('fx')]);
      expect((await prompt(c, id, [{ type: 'text', text: 'echo' }])).stopReason).toBe('end_turn');

      const names = requests[0]!.tools?.map((t) => t.name) ?? [];
      expect(names).toEqual(expect.arrayContaining(['read', 'write', 'mcp__fx__echo', 'mcp__fx__env', 'mcp__fx__pid']));
      expect(c.calls).toEqual(['session/request_permission']); // "Always allow" covers the 2nd call
      expect(toolOutput(c, 0)).toBe('echo: hi');
      expect(toolOutput(c, 1)).toBe('echo: again');
    });

    it('a server sees a small base env + the editor env, never UAS secrets', async () => {
      process.env['UAS_TEST_SECRET'] = 'sk-must-not-leak';
      try {
        const c = connect(
          mockProvider({ responses: [toolCallResponse('t1', 'mcp__fx__env', {}), textResponse('ok')] })
        );
        const id = await open(c, [server('fx', 'ok', [{ name: 'FROM_EDITOR', value: '1' }])]);
        await prompt(c, id, [{ type: 'text', text: 'env' }]);
        expect(JSON.parse(toolOutput(c))).toEqual({ secret: null, fromEditor: '1' });
      } finally {
        delete process.env['UAS_TEST_SECRET'];
      }
    });

    it('a server that exits, hangs, or does not exist is skipped; the session still opens', async () => {
      const { requests, provider } = recording();
      const c = connect(provider, 500);
      const started = Date.now();
      const id = await open(c, [
        server('dead', 'exit'),
        server('slow', 'hang'),
        { name: 'missing', command: join(root, 'no-such-binary'), args: [], env: [] },
        server('fx'),
      ]);
      expect(Date.now() - started).toBeLessThan(5_000);
      await prompt(c, id, [{ type: 'text', text: 'hi' }]);
      const mcpNames = (requests[0]!.tools ?? []).map((t) => t.name).filter((n) => n.startsWith('mcp__'));
      expect(mcpNames.sort()).toEqual(['mcp__fx__echo', 'mcp__fx__env', 'mcp__fx__pid']);
    });

    it('http/sse entries are skipped (mcpCapabilities not advertised); malformed stdio entries → -32602', async () => {
      const c = connect();
      await c.rpc.request('initialize', { protocolVersion: 1 });
      const http = { type: 'http', name: 'h', url: 'http://127.0.0.1:9/mcp', headers: [] };
      await expect(c.rpc.request('session/new', { cwd: root, mcpServers: [http] })).resolves.toHaveProperty(
        'sessionId'
      );
      await expect(c.rpc.request('session/new', { cwd: root, mcpServers: [{ name: 'bad' }] })).rejects.toThrow(
        /-32602/
      );
    });

    it('servers stop when the agent closes', async () => {
      const c = connect(mockProvider({ responses: [toolCallResponse('t1', 'mcp__fx__pid', {}), textResponse('ok')] }));
      const id = await open(c, [server('fx')]);
      await prompt(c, id, [{ type: 'text', text: 'pid' }]);
      const pid = Number(toolOutput(c));
      expect(isAlive(pid)).toBe(true);
      c.agent.close();
      await expect.poll(() => isAlive(pid), { timeout: 3_000 }).toBe(false);
    });
  });
});
