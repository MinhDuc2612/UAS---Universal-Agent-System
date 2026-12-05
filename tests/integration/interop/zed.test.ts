/**
 * UAS — Zed ACP adapter integration (IP-001 / IP-002, ACP protocolVersion 1).
 *
 * A mocked Zed client (a JSON-RPC peer on an in-memory transport) drives the
 * real adapter + runtime + tool executor over a temp project:
 *
 * - initialize negotiates protocolVersion 1; bad params → -32602
 * - session/new binds an absolute, existing cwd
 * - a prompt turn streams tool_call → permission round-trip → tool_call_update
 *   (with a diff) → agent_message_chunk, and ends with end_turn
 * - permission choices: allow_once / allow_always / reject_once / reject_always
 * - SG-001 deny never reaches the editor; sandbox escape blocked even when
 *   the editor allows; malformed editor reply fails closed
 * - session/cancel → stopReason cancelled, pending tool not run
 * - session/load replays history; later turns keep the conversation context
 * - `uas acp` speaks newline-delimited JSON-RPC on stdio
 *
 * NO network, NO live keys, NO Zed — the inference engine is a mock.
 */
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { createInterface } from 'node:readline';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';
import type { InferenceEngine } from '../../../src/runtime/agent-loop.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage, type StorageBackend } from '../../../src/runtime/storage/index.js';
import type { PermissionRule } from '../../../src/security/permissions.js';
import { InMemoryTransportPair } from '../../../src/interop/mcp/protocol.js';
import { JsonRpcClient } from '../../../src/interop/mcp/server.js';
import { createZedAcpAgent, type ZedAcpAgent } from '../../../src/interop/adapters/zed.js';
import type { AcpSessionNotification, AcpRequestPermissionParams } from '../../../src/interop/acp.js';
import { createCli } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

type Reply = unknown | ((params: AcpRequestPermissionParams) => unknown);

interface Zed {
  readonly rpc: JsonRpcClient;
  readonly agent: ZedAcpAgent;
  readonly updates: AcpSessionNotification['update'][];
  readonly permissionRequests: AcpRequestPermissionParams[];
  newSession(): Promise<string>;
  prompt(sessionId: string, text: string): Promise<{ stopReason: string }>;
  close(): void;
}

const allow = (optionId: string) => ({ outcome: { outcome: 'selected', optionId } });

describe('IP-001 integration: Zed ACP adapter (mocked Zed client)', () => {
  let root: string;
  let storage: StorageBackend;
  let runtimes: UasRuntime[];
  let zeds: Zed[];

  beforeEach(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), 'uas-zed-int-')));
    storage = createStorage({ backend: 'memory' });
    runtimes = [];
    zeds = [];
  });
  afterEach(async () => {
    for (const z of zeds) z.close();
    storage.close();
    await rm(root, { recursive: true, force: true });
  });

  function runtimeWith(provider: InferenceEngine): UasRuntime {
    const runtime = createRuntime({ provider, cwd: root, storage, memoryRoot: join(root, '.memory') });
    runtimes.push(runtime);
    return runtime;
  }

  function connect(provider: InferenceEngine, reply: Reply = allow('allow_once'), permissions?: PermissionRule[]): Zed {
    const runtime = runtimeWith(provider);
    const pair = new InMemoryTransportPair();
    const agent = createZedAcpAgent(pair.b, { runtime, ...(permissions ? { permissions } : {}) });
    const updates: AcpSessionNotification['update'][] = [];
    const permissionRequests: AcpRequestPermissionParams[] = [];
    const rpc = new JsonRpcClient(pair.a, {
      request: async (method, params) => {
        if (method !== 'session/request_permission') throw new Error(`unexpected ${method}`);
        const p = params as AcpRequestPermissionParams;
        permissionRequests.push(p);
        return typeof reply === 'function' ? (reply as (p: AcpRequestPermissionParams) => unknown)(p) : reply;
      },
      notification: (method, params) => {
        if (method === 'session/update') updates.push((params as AcpSessionNotification).update);
      },
    });
    const zed: Zed = {
      rpc,
      agent,
      updates,
      permissionRequests,
      async newSession() {
        await rpc.request('initialize', { protocolVersion: 1, clientCapabilities: {} });
        const res = await rpc.request<{ sessionId: string }>('session/new', { cwd: root, mcpServers: [] });
        return res.sessionId;
      },
      prompt: (sessionId, text) =>
        rpc.request('session/prompt', { sessionId, prompt: [{ type: 'text', text }] }) as Promise<{
          stopReason: string;
        }>,
      close: () => agent.close(),
    };
    zeds.push(zed);
    return zed;
  }

  const kinds = (z: Zed) => z.updates.map((u) => u.sessionUpdate);

  it('initialize negotiates protocolVersion 1 and rejects bad params', async () => {
    const zed = connect(mockProvider({ responses: [] }));
    const init = await zed.rpc.request<Record<string, unknown>>('initialize', { protocolVersion: 2 });
    expect(init).toMatchObject({
      protocolVersion: 1,
      agentCapabilities: { loadSession: true, promptCapabilities: { image: false } },
      agentInfo: { name: 'uas' },
      authMethods: [],
    });
    await expect(zed.rpc.request('initialize', {})).rejects.toThrow(/-32602/);
    await expect(zed.rpc.request('session/set_mode', {})).rejects.toThrow(/-32601/);
  });

  it('session/new requires an absolute existing cwd and creates a UAS session', async () => {
    const zed = connect(mockProvider({ responses: [] }));
    await expect(zed.rpc.request('session/new', { cwd: 'relative', mcpServers: [] })).rejects.toThrow(/absolute/);
    await expect(zed.rpc.request('session/new', { cwd: join(root, 'nope'), mcpServers: [] })).rejects.toThrow(
      /not a directory/
    );
    const id = await zed.newSession();
    expect(runtimes[0]!.sessions.getSession(id)?.provenance.agentId).toBe('zed-acp');
    await expect(zed.prompt('missing', 'hi')).rejects.toThrow(/Unknown session/);
  });

  it('streams the full loop: tool_call → permission → diff → agent text → end_turn', async () => {
    const zed = connect(
      mockProvider({
        responses: [toolCallResponse('t1', 'write', { path: 'hello.txt', content: 'hi\n' }), textResponse('done')],
      })
    );
    const id = await zed.newSession();
    const res = await zed.prompt(id, 'create hello.txt');

    expect(res.stopReason).toBe('end_turn');
    expect(kinds(zed)).toEqual(['tool_call', 'tool_call_update', 'agent_message_chunk']);
    const [call, done, text] = zed.updates;
    expect(call).toMatchObject({
      status: 'pending',
      kind: 'edit',
      title: 'write hello.txt',
      locations: [{ path: join(root, 'hello.txt') }],
    });
    // Permission round-trip is attached to the same tool call and offers all 4 choices.
    expect(zed.permissionRequests).toHaveLength(1);
    expect(zed.permissionRequests[0]!.sessionId).toBe(id);
    expect(zed.permissionRequests[0]!.toolCall.toolCallId).toBe((call as { toolCallId: string }).toolCallId);
    expect(zed.permissionRequests[0]!.options.map((o) => o.kind)).toEqual([
      'allow_once',
      'allow_always',
      'reject_once',
      'reject_always',
    ]);
    expect(done).toMatchObject({
      status: 'completed',
      content: [{ type: 'diff', path: join(root, 'hello.txt'), oldText: null, newText: 'hi\n' }, { type: 'content' }],
    });
    expect(text).toEqual({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'done' } });
    expect(await readFile(join(root, 'hello.txt'), 'utf8')).toBe('hi\n');
  });

  it('edit delivers a whole-file diff (old → new)', async () => {
    await writeFile(join(root, 'a.txt'), 'x=1\ny=0\n');
    const zed = connect(
      mockProvider({
        responses: [
          toolCallResponse('t1', 'edit', { path: 'a.txt', oldText: 'x=1', newText: 'x=2' }),
          textResponse('ok'),
        ],
      })
    );
    const id = await zed.newSession();
    await zed.prompt(id, 'bump x');
    expect(zed.updates[1]).toMatchObject({
      status: 'completed',
      content: [{ type: 'diff', path: join(root, 'a.txt'), oldText: 'x=1\ny=0\n', newText: 'x=2\ny=0\n' }, {}],
    });
  });

  it('reject_once: tool fails, file untouched, turn still ends normally', async () => {
    const zed = connect(
      mockProvider({
        responses: [toolCallResponse('t1', 'write', { path: 'no.txt', content: 'x' }), textResponse('ok')],
      }),
      allow('reject_once')
    );
    const id = await zed.newSession();
    expect((await zed.prompt(id, 'write')).stopReason).toBe('end_turn');
    expect(zed.updates[1]).toMatchObject({ sessionUpdate: 'tool_call_update', status: 'failed' });
    expect(existsSync(join(root, 'no.txt'))).toBe(false);
  });

  it('allow_once asks every time; allow_always asks once; reject_always never asks again', async () => {
    const twoWrites = () =>
      mockProvider({
        responses: [
          toolCallResponse('t1', 'write', { path: 'f.txt', content: '1' }),
          toolCallResponse('t2', 'write', { path: 'f.txt', content: '2' }),
          textResponse('ok'),
        ],
      });
    for (const [option, asked, finalContent] of [
      ['allow_once', 2, '2'],
      ['allow_always', 1, '2'],
      ['reject_always', 1, undefined],
    ] as const) {
      await rm(join(root, 'f.txt'), { force: true });
      const zed = connect(twoWrites(), allow(option));
      const id = await zed.newSession();
      await zed.prompt(id, 'write twice');
      expect(zed.permissionRequests, option).toHaveLength(asked);
      expect(existsSync(join(root, 'f.txt')) ? await readFile(join(root, 'f.txt'), 'utf8') : undefined).toBe(
        finalContent
      );
    }
  });

  it('SG-001 deny never reaches the editor (editor cannot override policy)', async () => {
    const zed = connect(
      mockProvider({
        responses: [toolCallResponse('t1', 'write', { path: 'x.txt', content: 'x' }), textResponse('ok')],
      }),
      allow('allow_always'),
      [
        { name: 'read', effect: 'allow', kind: 'file', actions: ['read'] },
        { name: 'deny-writes', effect: 'deny', kind: 'file', actions: ['write'], match: '**' },
      ]
    );
    const id = await zed.newSession();
    await zed.prompt(id, 'write');
    expect(zed.permissionRequests).toHaveLength(0);
    expect(zed.updates[1]).toMatchObject({
      status: 'failed',
      rawOutput: { error: expect.stringMatching(/Denied by policy/) },
    });
    expect(existsSync(join(root, 'x.txt'))).toBe(false);
  });

  it('sandbox still applies after the editor allows (no escape from the session root)', async () => {
    const zed = connect(
      mockProvider({
        responses: [toolCallResponse('t1', 'write', { path: '../escape.txt', content: 'x' }), textResponse('ok')],
      }),
      allow('allow_always')
    );
    const id = await zed.newSession();
    await zed.prompt(id, 'escape');
    expect(zed.updates[0]).not.toHaveProperty('locations');
    expect(zed.updates[1]).toMatchObject({ status: 'failed' });
    expect(existsSync(join(root, '..', 'escape.txt'))).toBe(false);
  });

  it('malformed or cancelled editor replies fail closed', async () => {
    for (const reply of [{ outcome: 'yes' }, { outcome: { outcome: 'cancelled' } }, allow('made_up')]) {
      const zed = connect(
        mockProvider({
          responses: [toolCallResponse('t1', 'write', { path: 'm.txt', content: 'x' }), textResponse('ok')],
        }),
        reply
      );
      const id = await zed.newSession();
      await zed.prompt(id, 'write');
      expect(zed.updates[1]).toMatchObject({ status: 'failed' });
    }
    expect(existsSync(join(root, 'm.txt'))).toBe(false);
  });

  it('session/cancel stops the turn with stopReason cancelled and skips pending tools', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let calls = 0;
    const provider: InferenceEngine = {
      chat: async (): Promise<ChatResponse> => {
        calls += 1;
        await gate;
        return toolCallResponse('t1', 'write', { path: 'late.txt', content: 'x' });
      },
    };
    const zed = connect(provider, allow('allow_always'));
    const id = await zed.newSession();
    const pending = zed.prompt(id, 'slow');
    zed.rpc.notify('session/cancel', { sessionId: id });
    release();
    expect((await pending).stopReason).toBe('cancelled');
    expect(calls).toBe(1); // the loop stopped; no further model calls
    expect(zed.permissionRequests).toHaveLength(0);
    expect(existsSync(join(root, 'late.txt'))).toBe(false);
  });

  it('session/load replays history and later turns keep the conversation context', async () => {
    const first = connect(
      mockProvider({
        responses: [toolCallResponse('t1', 'write', { path: 'n.txt', content: '1' }), textResponse('first-done')],
      }),
      allow('allow_always')
    );
    const id = await first.newSession();
    await first.prompt(id, 'first task');
    first.close();

    const requests: ChatRequest[] = [];
    const second = connect(mockProvider({ responses: [textResponse('second-done')], onCall: (r) => requests.push(r) }));
    await second.rpc.request('initialize', { protocolVersion: 1 });
    await second.rpc.request('session/load', { sessionId: id, cwd: root, mcpServers: [] });
    expect(kinds(second)).toEqual(['user_message_chunk', 'tool_call', 'tool_call_update', 'agent_message_chunk']);
    expect(second.updates[0]).toMatchObject({ content: { text: 'first task' } });
    expect(second.updates[2]).toMatchObject({ toolCallId: 't1', status: 'completed' });
    expect(second.updates[3]).toMatchObject({ content: { text: 'first-done' } });

    await second.prompt(id, 'second task');
    const sent = JSON.stringify(requests[0]!.messages);
    expect(sent).toContain('first task');
    expect(sent).toContain('first-done');
    expect(sent).toContain('second task');
    await expect(
      second.rpc.request('session/load', { sessionId: 'missing', cwd: root, mcpServers: [] })
    ).rejects.toThrow(/Unknown session/);
  });

  it('`uas acp` speaks newline-delimited JSON-RPC on stdio and exits 0 on EOF', async () => {
    const runtime = runtimeWith(mockProvider({ responses: [] }));
    const input = new PassThrough();
    const output = new PassThrough();
    const lines = createInterface({ input: output })[Symbol.asyncIterator]();
    const exit = createCli().execute('acp', [], {
      cwd: root,
      config: loadConfig({ cwd: root }),
      out: () => {},
      err: () => {},
      runtime,
      stdio: { input, output },
    });

    input.write('not json\n');
    expect(JSON.parse((await lines.next()).value as string)).toMatchObject({ id: null, error: { code: -32700 } });
    input.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: 1 } }) + '\n');
    expect(JSON.parse((await lines.next()).value as string)).toMatchObject({ id: 1, result: { protocolVersion: 1 } });
    input.end();
    expect(await exit).toBe(0);
  });
});
