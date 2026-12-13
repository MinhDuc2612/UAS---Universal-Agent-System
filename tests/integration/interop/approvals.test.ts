/**
 * The dashboard approval gate over the API (CC-002). A tool call that needs
 * approval (a write to package.json) waits; approve runs it, deny refuses it,
 * stop cancels the task. Real runtime + real API server, scripted model, no network.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import type { ChatResponse } from '../../../src/intelligence/providers/interface.js';
import type { InferenceEngine } from '../../../src/runtime/agent-loop.js';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { ApprovalQueue, type PendingApproval } from '../../../src/interop/api/approvals.js';
import { UasApiServer } from '../../../src/interop/api/server.js';

/** A model that asks to write package.json once, then says "done". */
function writesPackageJson(): InferenceEngine {
  let calls = 0;
  return {
    async chat(): Promise<ChatResponse> {
      calls += 1;
      return calls === 1
        ? {
            model: 'mock',
            content: [{ type: 'toolCall', id: 'c1', name: 'write', input: { path: 'package.json', content: '{}' } }],
            stopReason: 'toolCall',
            usage: { inputTokens: 10, outputTokens: 5 },
          }
        : {
            model: 'mock',
            content: [{ type: 'text', text: 'done' }],
            stopReason: 'end',
            usage: { inputTokens: 10, outputTokens: 5 },
          };
    },
  };
}

const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(): Promise<{ root: string; base: string; runtime: UasRuntime }> {
  const root = mkdtempSync(join(tmpdir(), 'uas-approvals-'));
  cleanup.push(() => rmSync(root, { recursive: true, force: true }));
  const approvals = new ApprovalQueue();
  const runtime = createRuntime({
    provider: writesPackageJson(),
    cwd: root,
    config: { ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'g') }), homeDir: join(root, 'home') },
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
    approver: approvals.approver,
  });
  cleanup.push(() => runtime.close());
  const server = new UasApiServer({ runtime, port: 0, approvals });
  const base = server.baseUrl(await server.listen());
  cleanup.push(() => server.close());
  return { root, base, runtime };
}

const json = { 'content-type': 'application/json' };

async function startTask(base: string): Promise<string> {
  const res = await fetch(`${base}/api/v1/tasks`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ task: 'edit package.json', model: 'mock' }),
  });
  return ((await res.json()) as { taskId: string }).taskId;
}

async function waitForApproval(base: string): Promise<PendingApproval> {
  for (let i = 0; i < 200; i++) {
    const { approvals } = (await (await fetch(`${base}/api/v1/approvals`)).json()) as {
      approvals: PendingApproval[];
    };
    if (approvals[0] !== undefined) return approvals[0];
    await new Promise((r) => setTimeout(r, 10));
  }
  throw new Error('no approval appeared');
}

function decide(base: string, id: string, decision: string): Promise<Response> {
  return fetch(`${base}/api/v1/approvals/${id}`, {
    method: 'POST',
    headers: json,
    body: JSON.stringify({ decision }),
  });
}

/** The whole SSE stream of a task (it ends after the result). */
async function streamEvents(base: string, taskId: string): Promise<Array<Record<string, unknown>>> {
  const text = await (await fetch(`${base}/api/v1/tasks/${taskId}/stream`)).text();
  return text
    .split('\n')
    .filter((l) => l.startsWith('data: ') && l !== 'data: {}')
    .map((l) => JSON.parse(l.slice(6)) as Record<string, unknown>);
}

describe('approval gate over the API', () => {
  it('GET /api/v1/tasks: the task is blocked while it waits, then done with its session (Phase 7b)', async () => {
    const { base } = await setup();
    const taskId = await startTask(base);
    const approval = await waitForApproval(base);
    const list = async (): Promise<Array<Record<string, unknown>>> =>
      ((await (await fetch(`${base}/api/v1/tasks`)).json()) as { tasks: Array<Record<string, unknown>> }).tasks;

    // The session is named while the task waits (CC-022): one row in the dashboard, not two.
    const [blocked] = await list();
    expect(blocked).toMatchObject({ id: taskId, task: 'edit package.json', state: 'blocked', iteration: 1 });
    expect(blocked?.['sessionId']).toEqual(expect.any(String));
    await decide(base, approval.id, 'approve');
    await streamEvents(base, taskId);
    const [done] = await list();
    expect(done).toMatchObject({ id: taskId, state: 'done', iteration: 2, sessionId: blocked?.['sessionId'] });
    // The session list names the session by its first message (CC-022).
    const { sessions } = (await (await fetch(`${base}/api/v1/sessions`)).json()) as {
      sessions: Array<{ id: string; title?: string }>;
    };
    expect(sessions.find((x) => x.id === done?.['sessionId'])?.title).toBe('edit package.json');
  });

  it('POST /api/v1/tasks/:id/stop closes the waiting approval, the task is stopped, its trace is /runs/<taskId>', async () => {
    const { base } = await setup();
    const taskId = await startTask(base);
    await waitForApproval(base);
    const stop = await fetch(`${base}/api/v1/tasks/${taskId}/stop`, { method: 'POST', headers: json, body: '{}' });
    expect(await stop.json()).toEqual({ id: taskId, stopping: true });
    await streamEvents(base, taskId);

    const get = async (path: string): Promise<Record<string, unknown>> =>
      (await (await fetch(`${base}${path}`)).json()) as Record<string, unknown>;
    expect((await get('/api/v1/approvals'))['approvals']).toEqual([]);
    expect((await get('/api/v1/tasks'))['tasks']).toEqual([expect.objectContaining({ id: taskId, state: 'stopped' })]);
    const run = await get(`/api/v1/runs/${taskId}`);
    expect((run['events'] as unknown[])[0]).toMatchObject({ kind: 'run.start', data: { note: 'edit package.json' } });
    expect((await fetch(`${base}/api/v1/tasks/nope/stop`, { method: 'POST', headers: json, body: '{}' })).status).toBe(
      404
    );
  });

  it('a write to package.json waits for the user, with why and impact; approve runs it', async () => {
    const { root, base } = await setup();
    const taskId = await startTask(base);

    const approval = await waitForApproval(base);
    expect(approval).toMatchObject({ taskId, kind: 'file', action: 'write', target: 'package.json' });
    expect(approval.reason).toContain('package.json');
    expect(approval.impact).toBe('Changes package.json on disk');
    expect(existsSync(join(root, 'package.json'))).toBe(false);

    expect((await decide(base, approval.id, 'approve')).status).toBe(200);
    const events = await streamEvents(base, taskId);
    expect(events.map((e) => e['type'])).toEqual(expect.arrayContaining(['approval', 'approval-closed', 'result']));
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe('{}');
  });

  it('deny refuses the write and the task goes on', async () => {
    const { root, base } = await setup();
    const taskId = await startTask(base);
    await decide(base, (await waitForApproval(base)).id, 'deny');

    const result = (await streamEvents(base, taskId)).find((e) => e['type'] === 'result')?.['result'] as {
      ok: boolean;
    };
    expect(result.ok).toBe(true);
    expect(existsSync(join(root, 'package.json'))).toBe(false);
  });

  it('stop cancels the task', async () => {
    const { root, base } = await setup();
    const taskId = await startTask(base);
    await decide(base, (await waitForApproval(base)).id, 'stop');

    const result = (await streamEvents(base, taskId)).find((e) => e['type'] === 'result')?.['result'] as {
      stopReason: string;
    };
    expect(result.stopReason).toBe('cancelled');
    expect(existsSync(join(root, 'package.json'))).toBe(false);
  });

  it('refuses a bad decision (400) and an unknown approval (404)', async () => {
    const { base } = await setup();
    expect((await decide(base, 'nope', 'maybe')).status).toBe(400);
    expect((await decide(base, 'nope', 'approve')).status).toBe(404);
  });

  it('serves the doctor checks and the cost used so far', async () => {
    const { base } = await setup();
    const { checks } = (await (await fetch(`${base}/api/v1/doctor`)).json()) as {
      checks: Array<{ name: string; ok: boolean }>;
    };
    expect(checks.map((c) => c.name)).toEqual(expect.arrayContaining(['node version', 'storage', 'gpu']));

    const taskId = await startTask(base);
    await decide(base, (await waitForApproval(base)).id, 'deny');
    await streamEvents(base, taskId);
    const cost = (await (await fetch(`${base}/api/v1/cost`)).json()) as {
      used: { calls: number; inputTokens: number };
      limits: Record<string, number>;
    };
    expect(cost.used.calls).toBe(2);
    expect(cost.used.inputTokens).toBe(20);
    expect(cost.limits).toEqual({});
  });
});
