/**
 * UAS — Offline guarantee suite (M11).
 *
 * Proves the core works with no network: local model (Ollama on loopback),
 * tools, memory vault, the agent loop, a fan-out project workflow, and the
 * real `uas run` path from config files to SQLite.
 *
 * Two layers:
 * - Always: an in-process guard (./guard.ts) blocks and records every
 *   non-loopback fetch/socket call; any recorded call fails the test, even
 *   one the code caught and hid.
 * - `npm run test:offline`: the same suite with the network cut at OS level
 *   (macOS seatbelt / Linux network namespace), plus a child-process probe
 *   that proves DNS and outbound TCP are really gone.
 */
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { syncWithFolder } from '../../src/infrastructure/offline-sync/index.js';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { AgentLoop } from '../../src/runtime/agent-loop.js';
import { ContextManager } from '../../src/runtime/context-manager.js';
import { MemoryVault } from '../../src/runtime/memory/vault.js';
import { fanOut } from '../../src/runtime/orchestration/fan-out.js';
import { agentLoopRunner } from '../../src/runtime/orchestration/orchestrator.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import { PermissionEngine } from '../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../src/security/sandbox.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';
import { installOfflineGuard, type OfflineGuard } from './guard.js';

const OS_LEVEL = process.env.UAS_OFFLINE_OS === '1';

let guard: OfflineGuard;
beforeAll(() => {
  guard = installOfflineGuard();
});
afterAll(() => guard.uninstall());

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uas-offline-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
  // No outbound call may happen, not even one that the code caught.
  expect(guard.blocked).toEqual([]);
});

function executor(): ToolExecutor {
  return new ToolExecutor({
    root,
    sandbox: new Sandbox({ root, backend: new NullSandbox() }),
    permissions: new PermissionEngine([
      { name: 'allow-files', effect: 'allow', kind: 'file' },
      { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    ]),
  });
}

/** A fake Ollama on loopback: lists `qwen3:8b` and answers `/api/chat` with `replies` in order. */
async function fakeOllama(replies: readonly object[]): Promise<{ url: string; server: Server }> {
  let next = 0;
  const server = createServer((req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'qwen3:8b', model: 'qwen3:8b', size: 5e9 }] }));
      return;
    }
    const message = replies[Math.min(next++, replies.length - 1)];
    res.end(JSON.stringify({ model: 'qwen3:8b', message, done: true, prompt_eval_count: 3, eval_count: 2 }) + '\n');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as net.AddressInfo;
  return { url: `http://127.0.0.1:${port}`, server };
}

describe('offline guarantee', () => {
  it('the guard really blocks external network', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow(/offline guard/);
    expect(() => net.connect(443, '93.184.216.34')).toThrow(/offline guard/);
    guard.blocked.length = 0;
  });

  it.runIf(OS_LEVEL)('OS level: a child process gets no DNS and no outbound TCP', () => {
    // The child is not patched by the guard: only the OS block can stop it.
    const probe = `
      const net = require('node:net'), dns = require('node:dns');
      const tcp = new Promise((r) => {
        const s = net.connect(443, '1.1.1.1');
        s.setTimeout(3000, () => { s.destroy(); r('open-or-hung'); });
        s.on('connect', () => { s.destroy(); r('open'); });
        s.on('error', () => r('blocked'));
      });
      dns.lookup('example.com', (e) => tcp.then((t) => console.log((e ? 'blocked' : 'resolved') + ' ' + t)));`;
    expect(execFileSync(process.execPath, ['-e', probe], { encoding: 'utf8' }).trim()).toBe('blocked blocked');
  });

  it('local model: Ollama on loopback answers', async () => {
    const { url, server } = await fakeOllama([{ role: 'assistant', content: 'hello offline' }]);
    try {
      const response = await new OllamaAdapter({ baseUrl: url }).chat({
        model: 'qwen3:8b',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      });
      expect(response.content).toContainEqual({ type: 'text', text: 'hello offline' });
    } finally {
      server.close();
    }
  });

  it('`uas run` end to end: config files, local model, tools, SQLite', async () => {
    const { url, server } = await fakeOllama([
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'write', arguments: { path: 'offline.txt', content: 'written offline' } } }],
      },
      {
        role: 'assistant',
        content: '',
        tool_calls: [{ function: { name: 'read', arguments: { path: 'offline.txt' } } }],
      },
      { role: 'assistant', content: 'done offline' },
    ]);
    // Cloud keys in the developer's shell must not add cloud providers here.
    const saved = { a: process.env.ANTHROPIC_API_KEY, o: process.env.OPENAI_API_KEY };
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.OPENAI_API_KEY;
    try {
      const globalDir = join(root, 'global');
      await mkdir(globalDir);
      await writeFile(
        join(globalDir, 'config.json'),
        JSON.stringify({ homeDir: join(root, 'home'), providers: { ollama: { enabled: true, baseUrl: url } } })
      );
      const project = join(root, 'project');
      await mkdir(project);
      const out: string[] = [];
      const ctx: CliContext = {
        cwd: project,
        config: loadConfig({ cwd: project, env: {}, globalDir }),
        out: (line) => out.push(line),
        err: (line) => out.push(line),
      };
      const cli = createCli();

      expect(await cli.execute('run', ['write a file and read it back', '--model', 'qwen3:8b'], ctx)).toBe(0);
      expect(out.join('\n')).toContain('done offline');
      expect(await readFile(join(project, 'offline.txt'), 'utf8')).toBe('written offline');
      expect(existsSync(join(root, 'home', 'uas.sqlite'))).toBe(true);

      // Read-only commands make no outbound call either (checked in afterEach).
      await cli.execute('status', [], ctx);
      await cli.execute('doctor', [], ctx);
    } finally {
      server.close();
      if (saved.a !== undefined) process.env.ANTHROPIC_API_KEY = saved.a;
      if (saved.o !== undefined) process.env.OPENAI_API_KEY = saved.o;
    }
  });

  it('memory vault writes, reads and searches', () => {
    const storage = createStorage({ backend: 'memory' });
    const vault = new MemoryVault({ rootDir: join(root, 'vault'), storage });
    vault.save({ id: 'mem_offline', title: 'Offline note', body: 'Works with no network.' });
    expect(vault.read('mem_offline').memory.title).toBe('Offline note');
    expect(vault.search('network').length).toBeGreaterThan(0);
    storage.close();
  });

  it('agent loop runs tools on disk', async () => {
    const loop = new AgentLoop({
      provider: mockProvider({
        responses: [
          toolCallResponse('tc-write', 'write', { path: 'offline.txt', content: 'no network needed' }),
          toolCallResponse('tc-read', 'read', { path: 'offline.txt' }),
          textResponse('done'),
        ],
      }),
      executor: executor(),
      context: new ContextManager(),
      model: 'mock-model',
    });
    const result = await loop.run('write a file and read it back');
    expect(result.ok).toBe(true);
    expect(await readFile(join(root, 'offline.txt'), 'utf8')).toBe('no network needed');
  });

  it('project workflow: fan-out over two tasks', async () => {
    const runner = agentLoopRunner({
      provider: mockProvider({ responses: [textResponse('task one done'), textResponse('task two done')] }),
      executor: executor(),
      model: 'mock-model',
    });
    const result = await fanOut({ runner, tasks: ['task one', 'task two'], maxConcurrency: 1 });
    expect(result.ok).toBe(true);
    expect(result.results.map((r) => r.output)).toEqual(['task one done', 'task two done']);
  });

  it('sync between two devices through a local folder (IF-009)', async () => {
    const folder = join(root, 'usb-drive');
    await mkdir(folder);
    const devices = ['a', 'b'].map((name) => {
      const storage = createStorage({ backend: 'memory' });
      return { storage, memory: new MemoryVault({ rootDir: join(root, name), storage }) };
    });
    const [a, b] = devices as [(typeof devices)[0], (typeof devices)[0]];
    a.memory.save({ id: 'mem_offline_sync', title: 'Synced', body: 'No network needed.' });
    syncWithFolder(a, folder);
    expect(syncWithFolder(b, folder).memoriesAdded).toBe(1);
    expect(b.memory.read('mem_offline_sync').memory.body).toBe('No network needed.');
  });
});
