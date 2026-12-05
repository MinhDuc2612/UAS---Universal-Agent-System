/**
 * UAS — Offline guarantee suite (Phase 0 / M11).
 *
 * Blocks every non-loopback network call (fetch + raw sockets), then proves
 * the core works with no network: local model (Ollama on loopback), tools,
 * memory vault, the agent loop, and a fan-out project workflow.
 *
 * ponytail: in-process guard, not an OS-level network namespace. It catches
 * every Node fetch/http/net call; native addons could bypass it. Run this
 * suite under `sandbox-exec` / `unshare -n` in CI if that ever matters.
 */
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { OllamaAdapter } from '../../src/intelligence/providers/ollama.js';
import { MemoryVault } from '../../src/runtime/memory/vault.js';
import { syncWithFolder } from '../../src/infrastructure/offline-sync/index.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { ContextManager } from '../../src/runtime/context-manager.js';
import { AgentLoop } from '../../src/runtime/agent-loop.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import { agentLoopRunner } from '../../src/runtime/orchestration/orchestrator.js';
import { fanOut } from '../../src/runtime/orchestration/fan-out.js';
import { PermissionEngine } from '../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../src/security/sandbox.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);

function blocked(host: string): Error {
  return new Error(`offline guard: blocked network access to ${host}`);
}

type Connect = (this: net.Socket, ...args: unknown[]) => net.Socket;
const socketProto = net.Socket.prototype as unknown as { connect: Connect };
let realConnect: Connect;
let realFetch: typeof fetch;

/** Target host of a Socket#connect call; undefined = local (IPC path or default localhost). */
function hostOf(args: unknown[]): string | undefined {
  // net.connect() passes its normalized args as one array.
  const list = Array.isArray(args[0]) ? (args[0] as unknown[]) : args;
  const [first, second] = list;
  if (typeof first === 'object' && first !== null) {
    const opts = first as { host?: string; path?: string };
    return opts.path !== undefined ? undefined : opts.host;
  }
  return typeof second === 'string' ? second : undefined;
}

beforeAll(() => {
  realFetch = globalThis.fetch;
  globalThis.fetch = (input, init) => {
    const url = new URL(input instanceof Request ? input.url : String(input));
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (!LOOPBACK.has(host)) return Promise.reject(blocked(host));
    return realFetch(input, init);
  };
  realConnect = socketProto.connect;
  socketProto.connect = function (this: net.Socket, ...args: unknown[]) {
    const host = hostOf(args);
    if (host !== undefined && !LOOPBACK.has(host)) throw blocked(host);
    return realConnect.apply(this, args);
  };
});

afterAll(() => {
  globalThis.fetch = realFetch;
  socketProto.connect = realConnect;
});

let root: string;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'uas-offline-'));
});
afterEach(async () => {
  await rm(root, { recursive: true, force: true });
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

describe('offline guarantee', () => {
  it('the guard really blocks external network', async () => {
    await expect(fetch('https://example.com/')).rejects.toThrow(/offline guard/);
    expect(() => net.connect(443, '93.184.216.34')).toThrow(/offline guard/);
  });

  it('local model: Ollama on loopback answers', async () => {
    const server = createServer((_req, res) => {
      res.setHeader('content-type', 'application/json');
      res.end(
        JSON.stringify({
          model: 'qwen',
          message: { role: 'assistant', content: 'hello offline' },
          done: true,
          prompt_eval_count: 3,
          eval_count: 2,
        })
      );
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const { port } = server.address() as net.AddressInfo;
      const ollama = new OllamaAdapter({ baseUrl: `http://127.0.0.1:${port}` });
      const response = await ollama.chat({
        model: 'qwen',
        messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
      });
      expect(response.content).toContainEqual({ type: 'text', text: 'hello offline' });
    } finally {
      server.close();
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
