/**
 * UAS — coding tools over MCP (IP-005..IP-009: Cursor, VS Code, Claude Code, OpenCode, Codex).
 *
 * A fake MCP client drives the real server, agent loop, policy and sandbox in a
 * temp project. NO network, NO live keys — the inference engine is a mock.
 */
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createCli } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { McpAgent, lineDiff, type McpAgentOptions } from '../../../src/interop/adapters/mcp-agent.js';
import { CODING_TOOLS, connectTool } from '../../../src/interop/connect.js';
import { InMemoryTransportPair } from '../../../src/interop/mcp/protocol.js';
import { JsonRpcClient, createMcpServer } from '../../../src/interop/mcp/server.js';
import type { InferenceEngine } from '../../../src/runtime/agent-loop.js';
import { createRuntime } from '../../../src/runtime/factory.js';
import { createStorage, type StorageBackend } from '../../../src/runtime/storage/index.js';
import { mockProvider, textResponse, toolCallResponse } from '../../unit/runtime/mock-provider.js';

interface Answer {
  readonly content: readonly { readonly text: string }[];
  readonly isError?: boolean;
}

const pick = (decision: string) => ({ action: 'accept', content: { decision } });
const write = (path: string, content: string) => toolCallResponse('c1', 'write', { path, content });

let root: string;
let storage: StorageBackend;
let closers: (() => void)[];

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'uas-tools-')));
  storage = createStorage({ backend: 'memory' });
  closers = [];
});
afterEach(async () => {
  for (const close of closers) close();
  storage.close();
  await rm(root, { recursive: true, force: true });
});

/** A connected client. `reply` answers questions; undefined = a client that cannot show them. */
async function connect(
  provider: InferenceEngine,
  reply?: unknown,
  options: Partial<McpAgentOptions> & { roots?: string[] } = {}
) {
  const runtime = createRuntime({ provider, cwd: root, storage, memoryRoot: join(root, '.memory') });
  const pair = new InMemoryTransportPair();
  const agent = new McpAgent({ runtime, cwd: root, ...options });
  const server = createMcpServer(pair.b, { executor: agent });
  closers.push(() => {
    server.close();
    agent.close();
  });
  const questions: string[] = [];
  const progress: { progress: number; message: string }[] = [];
  const rpc = new JsonRpcClient(pair.a, {
    request: async (method, params) => {
      if (method === 'roots/list') return { roots: options.roots!.map((r) => ({ uri: pathToFileURL(r).href })) };
      questions.push((params as { message: string }).message);
      return reply;
    },
    notification: (_method, params) => progress.push(params as (typeof progress)[number]),
  });
  await rpc.request('initialize', {
    protocolVersion: '2025-06-18',
    clientInfo: { name: 'test-tool' },
    capabilities: {
      ...(reply !== undefined ? { elicitation: {} } : {}),
      ...(options.roots !== undefined ? { roots: {} } : {}),
    },
  });
  const runTask = async (task: string, session?: string) => {
    const result = await rpc.request<Answer>('tools/call', {
      name: 'run_task',
      arguments: { task, ...(session !== undefined ? { session } : {}) },
      _meta: { progressToken: 'p1' },
    });
    return { text: result.content[0]!.text, isError: result.isError === true };
  };
  return { rpc, questions, progress, runTask };
}

describe('IP-005..IP-009: run_task over MCP', () => {
  it.each([
    ['2024-11-05', '2024-11-05'],
    ['2025-03-26', '2024-11-05'],
    ['2025-11-25', '2025-11-25'],
    ['2099-01-01', '2025-11-25'],
  ])('a client of %s gets %s; server/discover is refused', async (asked, given) => {
    const { rpc } = await connect(mockProvider({ responses: [] }));
    const info = await rpc.request<{ protocolVersion: string }>('initialize', { protocolVersion: asked });
    expect(info.protocolVersion).toBe(given);
    await expect(rpc.request('server/discover', {})).rejects.toThrow('-32601');
  });

  it('asks the user, changes the file, and returns the answer, the diff and the progress', async () => {
    await writeFile(join(root, 'a.txt'), 'one\ntwo\nthree\n');
    const { runTask, questions, progress } = await connect(
      mockProvider({ responses: [write('a.txt', 'one\n2\nthree\n'), textResponse('Changed two to 2.')] }),
      pick('Allow once')
    );
    const { text, isError } = await runTask('change two to 2');
    expect(isError).toBe(false);
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('one\n2\nthree\n');
    expect(text).toContain('Changed two to 2.');
    expect(text).toContain('-two\n+2');
    expect(questions).toEqual(['UAS wants to write a.txt\n\npath:\na.txt\n\ncontent:\none\n2\nthree\n']);
    expect(progress.map((p) => p.message)).toContain('write a.txt');
    expect(progress.map((p) => p.progress)).toEqual(progress.map((_, i) => i + 1));
  });

  it.each([
    ['reject', pick('Reject')],
    ['decline', { action: 'decline' }],
    ['a choice that was not offered', pick('yes')],
    ['a malformed reply', { ok: true }],
  ])('%s = no change', async (_name, reply) => {
    const { runTask } = await connect(mockProvider({ responses: [write('a.txt', 'x'), textResponse('No.')] }), reply);
    await runTask('write a.txt');
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
  });

  it('the question shows hidden characters and says when a long text is cut', async () => {
    const { runTask, questions } = await connect(
      mockProvider({ responses: [write('a.txt', `‮evil\u001b[2K${'x'.repeat(5000)}`), textResponse('ok')] }),
      pick('Reject')
    );
    await runTask('write');
    expect(questions[0]).toContain('\\u202eevil\\u001b[2K');
    expect(questions[0]).toContain('content (CUT: first 4000 of 5009 characters)');
  });

  it('a client that cannot ask: refuses the change and says how to allow it', async () => {
    const { runTask } = await connect(mockProvider({ responses: [write('a.txt', 'x'), textResponse('No.')] }));
    const { text } = await runTask('write a.txt');
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    expect(text).toContain('1 action(s) were refused');
    expect(text).toContain('--allow-edits');
  });

  it('--allow-edits covers project files only, not protected files, commands or other folders', async () => {
    const responses = [
      write('a.txt', 'x'),
      write('package.json', '{}'),
      write('../escape.txt', 'x'),
      toolCallResponse('c2', 'bash', { command: 'touch b.txt' }),
      textResponse('done'),
    ];
    const { runTask } = await connect(mockProvider({ responses }), undefined, { allowEdits: true });
    const { text } = await runTask('write files');
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('x');
    for (const f of ['package.json', '../escape.txt', 'b.txt']) expect(existsSync(join(root, f))).toBe(false);
    expect(text.match(/```diff/g)).toHaveLength(1);
  });

  it('continues an earlier task, also after a restart', async () => {
    const first = await connect(mockProvider({ responses: [textResponse('first answer')] }));
    const session = /Session: (\S+)/.exec((await first.runTask('first task')).text)![1]!;
    let seen = '';
    const second = await connect(
      mockProvider({ responses: [textResponse('second')], onCall: (r) => (seen = JSON.stringify(r.messages)) })
    );
    expect((await second.runTask('second task', session)).text).toContain(`Session: ${session}`);
    expect(seen).toContain('first task');
    expect((await second.runTask('third', 'no-such-session')).text).toContain('Unknown session');
  });

  it('stops when the client cancels the call', async () => {
    let started = (): void => {};
    const running = new Promise<void>((r) => (started = r));
    const { rpc, runTask } = await connect({
      // A model that never answers; like the real providers, it stops on the signal.
      chat: (request) => {
        started();
        return new Promise((_, reject) =>
          request.signal!.addEventListener('abort', () => reject(new Error('aborted')))
        );
      },
    } as InferenceEngine);
    const result = runTask('long task');
    await running;
    rpc.notify('notifications/cancelled', { requestId: 2 }); // 1 = initialize
    expect((await result).text).toContain('The task was stopped');
  });

  it('works in the folder that the client has open, but never in the whole home folder or disk', async () => {
    const other = join(root, 'other');
    await mkdir(other);
    const run = async (folder: string) => {
      const provider = mockProvider({ responses: [write('a.txt', 'x'), textResponse('ok')] });
      return (await connect(provider, undefined, { allowEdits: true, roots: [folder] })).runTask('write');
    };
    await run(other);
    expect(existsSync(join(other, 'a.txt'))).toBe(true);
    for (const bad of ['/', homedir()]) expect((await run(bad)).text).toContain('Open a project folder first');
  });
});

describe('IP-005..IP-009: uas connect', () => {
  const run = async (...argv: string[]) => {
    const lines: string[] = [];
    const log = (l: string) => lines.push(l);
    const code = await createCli().execute('connect', argv, {
      cwd: root,
      config: loadConfig({ cwd: root }),
      out: log,
      err: log,
    });
    return { code, text: lines.join('\n') };
  };

  it.each(Object.entries(CODING_TOOLS))('%s: writes its settings file', async (id, tool) => {
    expect((await run(id, '--model', 'm1', '--allow-edits')).code).toBe(0);
    const text = await readFile(join(root, tool.files[0]!), 'utf8');
    for (const part of ['uas', '"mcp"', '"--model"', '"m1"', '"--allow-edits"']) expect(text).toContain(part);
  });

  it('guided: lists the tools; several at once; --dry-run writes nothing', async () => {
    await writeFile(join(root, '.mcp.json'), '{}');
    const menu = await run();
    expect(menu.code).toBe(0);
    expect(menu.text).toMatch(/claude-code\s+Claude Code\s+\(this project has \.mcp\.json\)/);
    expect(menu.text).toContain('codex');

    const preview = await run('cursor,codex', '--dry-run');
    expect(preview.code).toBe(0);
    expect(preview.text).toContain('Cursor: would write');
    expect(preview.text).toContain('[mcp_servers.uas]');
    expect(existsSync(join(root, CODING_TOOLS['cursor']!.files[0]!))).toBe(false);

    expect((await run('cursor,codex')).code).toBe(0);
    expect(existsSync(join(root, CODING_TOOLS['cursor']!.files[0]!))).toBe(true);
    expect(existsSync(join(root, CODING_TOOLS['codex']!.files[0]!))).toBe(true);
    expect((await run('cursor,nope')).code).toBe(2);
  });

  it('tells that OpenCode cannot ask, and refuses an unknown tool', async () => {
    expect((await run('opencode')).text).toContain('uas connect opencode --allow-edits');
    expect(await run('toString')).toMatchObject({ code: 2, text: expect.stringContaining('Unknown tool') });
  });

  it('keeps the other settings, and replaces only its own entry', async () => {
    await writeFile(join(root, '.mcp.json'), '{"a":1,"mcpServers":{"other":{"command":"x"}}}');
    connectTool(CODING_TOOLS['vscode']!, root, ['old']);
    connectTool(CODING_TOOLS['claude-code']!, root, ['uas', 'mcp']);
    expect(JSON.parse(await readFile(join(root, '.mcp.json'), 'utf8'))).toEqual({
      a: 1,
      mcpServers: { other: { command: 'x' }, uas: { type: 'stdio', command: 'uas', args: ['mcp'], tools: ['*'] } },
    });

    const codex = CODING_TOOLS['codex']!;
    const before = 'model = "m"\n\n[mcp_servers.other]\ncommand = "x"';
    const once = codex.add(before, ['old', 'a'])!;
    expect(codex.add(`${once}\n[tail]\nx = 1\n`, ['uas', 'mcp'])).toBe(
      `${before}\n\n[mcp_servers.uas]\ncommand = "uas"\nargs = ["mcp"]\ntool_timeout_sec = 3600\n\n[tail]\nx = 1\n`
    );
  });

  it.each([
    ['opencode', 'opencode.jsonc', '{\n  // my note\n  "mcp": {}\n}'],
    ['cursor', '.cursor/mcp.json', '{"mcpServers": []}'],
    ['codex', '.codex/config.toml', '[mcp_servers]\nuas = { command = "x" }\n'],
  ])('%s: does not touch a file it cannot edit safely', async (id, file, text) => {
    await mkdir(dirname(join(root, file)), { recursive: true });
    await writeFile(join(root, file), text);
    expect((await run(id)).code).toBe(1);
    expect(await readFile(join(root, file), 'utf8')).toBe(text);
  });
});

it.each([
  ['a\nb\nc', 'x\nb\nc', '@@ -1,3 +1,3 @@\n-a\n+x\n b\n c'],
  ['a\nb', 'a\nb\nc', '@@ -1,2 +1,3 @@\n a\n b\n+c'],
  ['1\n2\n3\n4\n5\n6\n7\n8\n9', '1\n2\n3\n4\n6\n7\n8\n9', '@@ -2,7 +2,6 @@\n 2\n 3\n 4\n-5\n 6\n 7\n 8'],
  ['', 'a', '@@ -0,0 +1,1 @@\n+a'],
])('lineDiff %j to %j', (before, after, hunk) => {
  expect(lineDiff('f', before, after)).toBe(`--- ${before === '' ? '/dev/null' : 'f'}\n+++ f\n${hunk}`);
});
