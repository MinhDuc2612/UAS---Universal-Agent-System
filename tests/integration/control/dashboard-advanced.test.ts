/**
 * UAS — Dashboard advanced views, API side (CC-004 … CC-009).
 *
 * Each block drives the real API server over loopback with a mock model:
 * agents (create/use/delete), routing (config write keeps other keys),
 * project + worktrees + session delete, workflows (fan-out, gate approve /
 * reject, stop), memory (list/read/save/supersede), run traces, permissions.
 * No network beyond loopback, no live keys.
 */
import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { WorkItems } from '../../../src/runtime/work-items.js';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { ChatRequest } from '../../../src/intelligence/providers/interface.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { UasApiServer } from '../../../src/interop/api/server.js';
import { textResponse } from '../../unit/runtime/mock-provider.js';

/** Text of the last user message (the task). */
function lastUserText(request: ChatRequest): string {
  const user = [...request.messages].reverse().find((m) => m.role === 'user');
  return user?.content.map((b) => (b.type === 'text' ? b.text : '')).join('') ?? '';
}

interface Harness {
  runtime: UasRuntime;
  server: UasApiServer;
  base: string;
  root: string;
  requests: ChatRequest[];
  /** Lets a blocked "slow" task finish. */
  release: () => void;
}

const open: Harness[] = [];

/** A server whose model answers `done: <task>`; a task containing "slow" waits for `release()`. */
async function start(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), 'uas-dash-adv-'));
  const requests: ChatRequest[] = [];
  let release!: () => void;
  const slow = new Promise<void>((r) => (release = r));
  const runtime = createRuntime({
    provider: {
      async chat(request: ChatRequest) {
        requests.push(request);
        const task = lastUserText(request);
        if (task.includes('slow')) await slow;
        return textResponse(`done: ${task}`);
      },
    },
    cwd: root,
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'memory'),
  });
  const server = new UasApiServer({ runtime, port: 0, configDir: join(root, 'home') });
  const base = server.baseUrl(await server.listen());
  const h = { runtime, server, base, root, requests, release };
  open.push(h);
  return h;
}

afterEach(async () => {
  for (const h of open.splice(0)) {
    h.release();
    await h.server.close();
    h.runtime.close();
    await rm(h.root, { recursive: true, force: true });
  }
});

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type Json = Record<string, any>;

async function call(h: Harness, method: string, path: string, body?: unknown): Promise<{ status: number; json: Json }> {
  const res = await fetch(`${h.base}${path}`, {
    method,
    headers: { 'content-type': 'application/json' },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, json: (await res.json()) as Json };
}

async function waitFor<T>(fn: () => Promise<T | undefined>, label: string): Promise<T> {
  for (let i = 0; i < 300; i++) {
    const v = await fn();
    if (v !== undefined) return v;
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error(`timed out waiting for ${label}`);
}

async function runTaskToEnd(h: Harness, body: Record<string, unknown>): Promise<void> {
  const { json } = await call(h, 'POST', '/api/v1/tasks', body);
  await (await fetch(`${h.base}${json['stream']}`)).text(); // the SSE stream ends with the task
}

describe('CC-004 agents', () => {
  it('creates an agent, runs a task with its prompt + model, and deletes it', async () => {
    const h = await start();
    const created = await call(h, 'POST', '/api/v1/agents', {
      id: 'reviewer',
      name: 'Reviewer',
      model: 'mock:review-model',
      profile: 'review',
      systemPrompt: 'You review code. Be blunt.',
    });
    expect(created.status).toBe(200);
    expect((await call(h, 'GET', '/api/v1/agents')).json['agents'].map((a: Json) => a['id'])).toEqual(['reviewer']);

    await runTaskToEnd(h, { task: 'check this', agent: 'reviewer' });
    const req = h.requests.at(-1)!;
    expect(req.model).toBe('mock:review-model');
    expect(req.messages[0]?.content[0]).toEqual({ type: 'text', text: 'You review code. Be blunt.' });

    expect((await call(h, 'DELETE', '/api/v1/agents/reviewer')).status).toBe(200);
    expect((await call(h, 'DELETE', '/api/v1/agents/reviewer')).status).toBe(404);
  });

  it('rejects a bad agent id and a task naming an unknown agent', async () => {
    const h = await start();
    expect((await call(h, 'POST', '/api/v1/agents', { id: '../x', name: 'X' })).status).toBe(400);
    expect((await call(h, 'POST', '/api/v1/tasks', { task: 't', agent: 'ghost' })).status).toBe(400);
  });
});

describe('CC-005 routing', () => {
  it('writes defaultModel + routes and keeps every other config key', async () => {
    const h = await start();
    const home = join(h.root, 'home');
    await mkdir(home, { recursive: true });
    await writeFile(join(home, 'config.json'), JSON.stringify({ providers: { anthropic: { apiKey: 'k-123' } } }));

    const saved = await call(h, 'POST', '/api/v1/routing', {
      defaultModel: 'ollama:qwen3:8b',
      routes: [{ match: 'qwen', provider: 'ollama' }],
    });
    expect(saved.status).toBe(200);
    const file = JSON.parse(await readFile(join(home, 'config.json'), 'utf8'));
    expect(file.providers.anthropic.apiKey).toBe('k-123');
    expect(file.defaultModel).toBe('ollama:qwen3:8b');
    expect(file.routes).toEqual([{ match: 'qwen', provider: 'ollama' }]);
    expect((await stat(join(home, 'config.json'))).mode & 0o777).toBe(0o600);

    const got = await call(h, 'GET', '/api/v1/routing');
    expect(got.json['saved'].defaultModel).toBe('ollama:qwen3:8b');
    expect(got.json['active'].defaultModel).toBeUndefined(); // applies after restart

    await call(h, 'POST', '/api/v1/routing', { defaultModel: null });
    expect(JSON.parse(await readFile(join(home, 'config.json'), 'utf8')).defaultModel).toBeUndefined();
  });

  it('refuses invalid routes and writes nothing', async () => {
    const h = await start();
    const bad = await call(h, 'POST', '/api/v1/routing', { routes: [{ match: '', provider: 'ollama' }] });
    expect(bad.status).toBe(400);
    await expect(stat(join(h.root, 'home', 'config.json'))).rejects.toThrow();
  });
});

describe('CC-006 project', () => {
  it('shows the project, its git worktrees, and deletes a session', async () => {
    const h = await start();
    const git = (...args: string[]) => execFileSync('git', args, { cwd: h.root, stdio: 'ignore' });
    git('init', '-q', '-b', 'main');
    git('-c', 'user.name=t', '-c', 'user.email=t@example.com', 'commit', '-q', '--allow-empty', '-m', 'init');

    const project = await call(h, 'GET', '/api/v1/project');
    expect(project.json['git'].branch).toBe('main');
    expect(project.json['git'].worktrees).toHaveLength(1);
    expect(project.json['git'].worktrees[0].branch).toBe('main');

    await runTaskToEnd(h, { task: 'hello' });
    const [session] = (await call(h, 'GET', '/api/v1/sessions')).json['sessions'];
    expect((await call(h, 'DELETE', `/api/v1/sessions/${session.id}`)).status).toBe(200);
    expect((await call(h, 'GET', '/api/v1/sessions')).json['sessions']).toHaveLength(0);
    expect((await call(h, 'DELETE', `/api/v1/sessions/${session.id}`)).status).toBe(404);
  });

  it('returns git: null outside a repo', async () => {
    const h = await start();
    expect((await call(h, 'GET', '/api/v1/project')).json['git']).toBeNull();
  });
});

describe('CC-007 workflows', () => {
  const status = (h: Harness, id: string, want: string) =>
    waitFor(async () => {
      const wf = (await call(h, 'GET', `/api/v1/workflows/${id}`)).json['workflow'];
      return wf.status === want ? (wf as Json) : undefined;
    }, `workflow ${want}`);

  it('runs fan-out, waits at the gate with earlier outputs, then completes on approve', async () => {
    const h = await start();
    const started = await call(h, 'POST', '/api/v1/workflows', {
      name: 'plan-review-build',
      stages: [
        { kind: 'fanOut', tasks: ['task A', 'task B'] },
        { kind: 'gate', name: 'review' },
        { kind: 'fanOut', tasks: ['task C'] },
      ],
    });
    expect(started.status).toBe(202);
    const id = started.json['workflow'].id;

    const waiting = await status(h, id, 'waiting');
    expect(waiting['gate'].name).toBe('review');
    expect(waiting['gate'].proposal).toContain('done: task A');
    expect(waiting['stages'].map((s: Json) => s['state'])).toEqual(['done', 'waiting', 'pending']);

    expect((await call(h, 'POST', `/api/v1/workflows/${id}/gate`, { decision: 'approve' })).status).toBe(200);
    const done = await status(h, id, 'completed');
    expect(done['stages'].map((s: Json) => s['state'])).toEqual(['done', 'approved', 'done']);
    expect(done['stages'][2].results[0].output).toBe('done: task C');
  });

  it('a rejected gate stops the workflow', async () => {
    const h = await start();
    const { json } = await call(h, 'POST', '/api/v1/workflows', {
      name: 'gated',
      stages: [
        { kind: 'gate', name: 'go?', proposal: 'Ship it' },
        { kind: 'fanOut', tasks: ['never'] },
      ],
    });
    await status(h, json['workflow'].id, 'waiting');
    await call(h, 'POST', `/api/v1/workflows/${json['workflow'].id}/gate`, { decision: 'reject' });
    const wf = await status(h, json['workflow'].id, 'rejected');
    expect(wf['stages'].map((s: Json) => s['state'])).toEqual(['rejected', 'pending']);
    expect(h.requests.some((r) => lastUserText(r) === 'never')).toBe(false);
  });

  it('stop cancels a running workflow', async () => {
    const h = await start();
    const { json } = await call(h, 'POST', '/api/v1/workflows', {
      name: 'long',
      stages: [
        { kind: 'fanOut', tasks: ['slow job'] },
        { kind: 'fanOut', tasks: ['after'] },
      ],
    });
    const id = json['workflow'].id;
    await waitFor(async () => (h.requests.length > 0 ? true : undefined), 'model call');
    expect((await call(h, 'POST', `/api/v1/workflows/${id}/stop`)).status).toBe(200);
    h.release();
    await status(h, id, 'stopped');
    expect(h.requests.some((r) => lastUserText(r) === 'after')).toBe(false);
    expect((await call(h, 'POST', `/api/v1/workflows/${id}/stop`)).status).toBe(404);
  });

  it('rejects a bad spec and an unknown agent', async () => {
    const h = await start();
    expect((await call(h, 'POST', '/api/v1/workflows', { name: 'x', stages: [] })).status).toBe(400);
    const ghost = await call(h, 'POST', '/api/v1/workflows', {
      name: 'x',
      stages: [{ kind: 'fanOut', tasks: ['t'] }],
      agent: 'ghost',
    });
    expect(ghost.status).toBe(400);
  });
});

describe('CC-008 memory', () => {
  it('lists, reads, saves and supersedes memories', async () => {
    const h = await start();
    const saved = await call(h, 'POST', '/api/v1/memory', {
      title: 'Use pnpm',
      body: 'We use pnpm.',
      kind: 'decision',
    });
    expect(saved.status).toBe(201);
    const id = saved.json['id'];

    const read = await call(h, 'GET', `/api/v1/memory/${encodeURIComponent(id)}`);
    expect(read.json['memory'].body).toContain('We use pnpm.');
    expect(read.json['status']).toBe('active');

    const next = await call(h, 'POST', `/api/v1/memory/${encodeURIComponent(id)}/supersede`, {
      title: 'Use npm',
      body: 'We moved to npm.',
      kind: 'decision',
    });
    expect(next.status).toBe(201);
    const entries = (await call(h, 'GET', '/api/v1/memory')).json['entries'] as Json[];
    expect(entries.find((e) => e['id'] === id)?.['status']).toBe('superseded');
    expect(entries.find((e) => e['id'] === next.json['id'])?.['status']).toBe('active');
    expect(entries[0]?.['body']).toBeUndefined();

    const hits = (await call(h, 'GET', '/api/v1/memory?query=npm')).json['results'] as Json[];
    expect(hits.map((r) => r['memory'].id)).toContain(next.json['id']);
  });

  it('rejects missing fields, a bad kind, and an unknown id', async () => {
    const h = await start();
    expect((await call(h, 'POST', '/api/v1/memory', { title: '', body: 'x' })).status).toBe(400);
    expect((await call(h, 'POST', '/api/v1/memory', { title: 't', body: 'x', kind: 'bogus' })).status).toBe(400);
    expect((await call(h, 'GET', '/api/v1/memory/nope')).status).toBe(404);
  });
});

describe('CC-009 runs + permissions', () => {
  it('lists runs with task, state and events, and serves one trace', async () => {
    const h = await start();
    await runTaskToEnd(h, { task: 'trace me' });
    const runs = (await call(h, 'GET', '/api/v1/runs')).json['runs'] as Json[];
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({ note: 'trace me', state: 'completed' });

    const one = await call(h, 'GET', `/api/v1/runs/${runs[0]!['id']}`);
    expect(one.json['events'][0].kind).toBe('run.start');
    expect(one.json['events'].at(-1).kind).toBe('run.end');
    expect((await call(h, 'GET', '/api/v1/runs/..%2F..%2Fsecret')).status).toBe(404);
  });

  it('shows the effective permission layers', async () => {
    const h = await start();
    const perms = (await call(h, 'GET', '/api/v1/permissions')).json;
    const runtime = (perms['layers'] as Json[]).find((l) => l['name'] === 'runtime');
    expect(runtime?.['rules'].map((r: Json) => r['name'])).toContain('allow-files');
    expect(perms['protectedConfigs']).toContain('package.json');
  });
});

describe('ECC control pane: work items', () => {
  it('serves the work items of `uas work`', async () => {
    const h = await start();
    new WorkItems(h.runtime.storage).upsert({ title: 'Write the docs', owner: 'qwen' });
    const { status, json } = await call(h, 'GET', '/api/v1/work-items');
    expect(status).toBe(200);
    expect(json['workItems']).toMatchObject([{ id: 'w1', title: 'Write the docs', status: 'open', owner: 'qwen' }]);
  });
});
