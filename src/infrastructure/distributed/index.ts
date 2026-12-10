/**
 * UAS — Distributed workers (IF-005): pool, queue, load balancing, failover.
 *
 * The server keeps a FIFO task queue and a registry of workers. Workers are
 * other machines running `uas worker`: they register, send heartbeats, and
 * pull tasks only while they have free capacity, so busy workers get no new
 * work (pull-based load balancing). A worker that misses heartbeats for
 * `heartbeatTtlMs` is marked lost and its running tasks go back to the queue
 * (failover), up to `maxAttempts` runs per task. Only the user who registered
 * a worker can act for it. Everything is audited (worker.*, task.*).
 *
 * With `storage`, every task change is saved (`worker/task/<id>`), so the
 * queue survives a server restart: tasks that were running go back to the
 * queue (their worker is gone), finished tasks older than 7 days are dropped.
 * Workers are not saved: after a restart they get 404 and register again.
 * Delivery is at-least-once: a task cut off by a restart runs again.
 */
import { randomUUID } from 'node:crypto';
import type { UasRuntime } from '../../runtime/factory.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import type { AuditLog } from '../../security/audit-log.js';

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed';

export interface QueuedTask {
  readonly id: string;
  readonly task: string;
  readonly model?: string;
  /** Worker labels the task needs (e.g. ["gpu"]). */
  readonly labels: readonly string[];
  readonly submittedBy: string;
  /** Place in the queue (submit order); kept across restarts. */
  readonly seq: number;
  status: TaskStatus;
  attempts: number;
  workerId?: string;
  result?: { ok: boolean; output: string; error?: string };
  readonly createdAt: string;
  updatedAt: string;
}

export interface WorkerInfo {
  readonly id: string;
  readonly name: string;
  readonly owner: string;
  readonly capacity: number;
  readonly labels: readonly string[];
  readonly registeredAt: string;
  lastSeen: number;
  status: 'active' | 'lost';
  running: string[];
}

export class WorkerPool {
  private readonly workers = new Map<string, WorkerInfo>();
  private readonly tasks = new Map<string, QueuedTask>();
  private readonly order: string[] = [];
  private seq = 0;
  private readonly ttl: number;
  private readonly maxAttempts: number;
  private readonly now: () => number;

  constructor(
    private readonly options: {
      audit?: AuditLog | undefined;
      storage?: StorageBackend | undefined;
      heartbeatTtlMs?: number;
      maxAttempts?: number;
      now?: () => number;
    } = {}
  ) {
    this.ttl = options.heartbeatTtlMs ?? 30_000;
    this.maxAttempts = options.maxAttempts ?? 3;
    this.now = options.now ?? Date.now;
    this.restore();
  }

  private static readonly KEEP_FINISHED_MS = 7 * 86_400_000;

  private save(t: QueuedTask): void {
    this.options.storage?.set(`worker/task/${t.id}`, t);
  }

  /** Load the saved queue after a restart. */
  private restore(): void {
    const storage = this.options.storage;
    if (!storage) return;
    const saved = storage
      .keys('worker/task/')
      .map((k) => storage.get<QueuedTask>(k))
      .filter((t): t is QueuedTask => t !== undefined)
      .sort((a, b) => a.seq - b.seq);
    this.seq = saved.reduce((n, t) => Math.max(n, t.seq + 1), 0);
    for (const t of saved) {
      const finished = t.status === 'done' || t.status === 'failed';
      if (finished && this.now() - Date.parse(t.updatedAt) > WorkerPool.KEEP_FINISHED_MS) {
        storage.delete(`worker/task/${t.id}`);
        continue;
      }
      if (t.status === 'running') {
        t.status = 'queued';
        delete t.workerId;
        this.save(t);
      }
      this.tasks.set(t.id, t);
      this.order.push(t.id);
    }
  }

  private log(actor: string, action: string, target: string, outcome = 'ok', context?: Record<string, unknown>): void {
    this.options.audit?.record({ actor, action, target, outcome, ...(context ? { context } : {}) });
  }

  register(name: string, owner: string, capacity = 1, labels: readonly string[] = []): WorkerInfo {
    const w: WorkerInfo = {
      id: randomUUID(),
      name,
      owner,
      capacity: Math.max(1, Math.floor(capacity)),
      labels,
      registeredAt: new Date(this.now()).toISOString(),
      lastSeen: this.now(),
      status: 'active',
      running: [],
    };
    this.workers.set(w.id, w);
    this.log(owner, 'worker.register', w.id, 'ok', { name, capacity: w.capacity, labels });
    return w;
  }

  worker(id: string): WorkerInfo | undefined {
    return this.workers.get(id);
  }

  heartbeat(id: string): boolean {
    this.reap();
    const w = this.workers.get(id);
    if (!w || w.status === 'lost') return false; // a lost worker must register again
    w.lastSeen = this.now();
    return true;
  }

  submit(task: string, by: string, opts: { model?: string; labels?: readonly string[] } = {}): QueuedTask {
    const at = new Date(this.now()).toISOString();
    const t: QueuedTask = {
      id: randomUUID(),
      task,
      ...(opts.model !== undefined ? { model: opts.model } : {}),
      labels: opts.labels ?? [],
      submittedBy: by,
      seq: this.seq++,
      status: 'queued',
      attempts: 0,
      createdAt: at,
      updatedAt: at,
    };
    this.tasks.set(t.id, t);
    this.order.push(t.id);
    this.save(t);
    this.log(by, 'task.submit', t.id, 'ok', { labels: t.labels });
    return t;
  }

  task(id: string): QueuedTask | undefined {
    return this.tasks.get(id);
  }

  /** The next queued task this worker can take, or undefined (full, lost, or nothing fits). */
  next(workerId: string): QueuedTask | undefined {
    this.reap();
    const w = this.workers.get(workerId);
    if (!w || w.status !== 'active' || w.running.length >= w.capacity) return undefined;
    w.lastSeen = this.now();
    const id = this.order.find((tid) => {
      const t = this.tasks.get(tid)!;
      return t.status === 'queued' && t.labels.every((l) => w.labels.includes(l));
    });
    if (id === undefined) return undefined;
    const t = this.tasks.get(id)!;
    t.status = 'running';
    t.attempts += 1;
    t.workerId = w.id;
    t.updatedAt = new Date(this.now()).toISOString();
    w.running.push(t.id);
    this.save(t);
    this.log(w.owner, 'task.assign', t.id, 'ok', { worker: w.id, attempt: t.attempts });
    return t;
  }

  complete(workerId: string, taskId: string, result: { ok: boolean; output: string; error?: string }): QueuedTask {
    const w = this.workers.get(workerId);
    const t = this.tasks.get(taskId);
    if (!w || !t || t.workerId !== workerId || t.status !== 'running') {
      throw new Error(`task ${taskId} is not running on worker ${workerId}`);
    }
    w.running = w.running.filter((id) => id !== taskId);
    w.lastSeen = this.now();
    t.status = result.ok ? 'done' : 'failed';
    t.result = result;
    t.updatedAt = new Date(this.now()).toISOString();
    this.save(t);
    this.log(w.owner, 'task.complete', t.id, t.status, { worker: w.id });
    return t;
  }

  /** Failover: mark silent workers lost and requeue their tasks. Returns the number requeued. */
  reap(): number {
    let requeued = 0;
    for (const w of this.workers.values()) {
      if (w.status !== 'active' || this.now() - w.lastSeen <= this.ttl) continue;
      w.status = 'lost';
      this.log(w.owner, 'worker.lost', w.id, 'ok', { running: w.running.length });
      for (const id of w.running) {
        const t = this.tasks.get(id)!;
        delete t.workerId;
        t.updatedAt = new Date(this.now()).toISOString();
        if (t.attempts >= this.maxAttempts) {
          t.status = 'failed';
          t.result = { ok: false, output: '', error: `worker lost ${t.attempts} times` };
        } else {
          t.status = 'queued';
          requeued++;
        }
        this.save(t);
        this.log(w.owner, 'task.requeue', t.id, t.status, { from: w.id });
      }
      w.running = [];
    }
    return requeued;
  }

  stats(): { workers: WorkerInfo[]; queued: number; running: number; done: number; failed: number } {
    this.reap();
    const count = (s: TaskStatus): number => [...this.tasks.values()].filter((t) => t.status === s).length;
    return {
      workers: [...this.workers.values()],
      queued: count('queued'),
      running: count('running'),
      done: count('done'),
      failed: count('failed'),
    };
  }
}

export interface WorkerReply {
  readonly status: number;
  readonly body: unknown;
}

const str = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() !== '' ? v : undefined);
const strs = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : []);

/** HTTP routes under /api/v1/workers (RBAC: `run`, see requiredPermission). */
export async function workerRoute(
  method: string,
  path: string,
  user: string,
  body: () => Promise<unknown>,
  pool: WorkerPool
): Promise<WorkerReply | undefined> {
  const b = async (): Promise<Record<string, unknown>> => ((await body()) as Record<string, unknown> | undefined) ?? {};
  if (path === '/api/v1/workers' && method === 'GET') return { status: 200, body: pool.stats() };
  if (path === '/api/v1/workers/register' && method === 'POST') {
    const x = await b();
    const name = str(x['name']);
    if (name === undefined) return { status: 400, body: { error: 'name is required' } };
    const cap = typeof x['capacity'] === 'number' ? x['capacity'] : 1;
    return { status: 201, body: { worker: pool.register(name, user, cap, strs(x['labels'])) } };
  }
  if (path === '/api/v1/workers/tasks' && method === 'POST') {
    const x = await b();
    const task = str(x['task']);
    if (task === undefined) return { status: 400, body: { error: 'task is required' } };
    const model = str(x['model']);
    return {
      status: 201,
      body: { task: pool.submit(task, user, { ...(model ? { model } : {}), labels: strs(x['labels']) }) },
    };
  }
  const t = /^\/api\/v1\/workers\/tasks\/([\w-]+)$/.exec(path);
  if (t && method === 'GET') {
    const task = pool.task(t[1]!);
    return task ? { status: 200, body: { task } } : { status: 404, body: { error: 'no such task' } };
  }
  const m = /^\/api\/v1\/workers\/([\w-]+)\/(heartbeat|next|tasks\/([\w-]+))$/.exec(path);
  if (!m || method !== 'POST') return undefined;
  const w = pool.worker(m[1]!);
  if (!w || w.owner !== user) return { status: 404, body: { error: 'no such worker' } };
  if (m[2] === 'heartbeat') {
    return pool.heartbeat(w.id) ? { status: 200, body: { ok: true } } : { status: 410, body: { error: 'worker lost' } };
  }
  if (m[2] === 'next') {
    const task = pool.next(w.id) ?? null;
    // A lost worker must register again; its old tasks went back to the queue.
    if (w.status === 'lost') return { status: 410, body: { error: 'worker lost' } };
    return { status: 200, body: { task } };
  }
  const x = await b();
  try {
    const done = pool.complete(w.id, m[3]!, {
      ok: x['ok'] === true,
      output: typeof x['output'] === 'string' ? x['output'] : '',
      ...(str(x['error']) ? { error: str(x['error'])! } : {}),
    });
    return { status: 200, body: { task: done } };
  } catch (err) {
    return { status: 409, body: { error: (err as Error).message } };
  }
}

export interface WorkerClientOptions {
  readonly url: string;
  readonly token: string;
  readonly runtime: UasRuntime;
  readonly name: string;
  readonly capacity?: number;
  readonly labels?: readonly string[];
  readonly pollMs?: number;
  readonly heartbeatMs?: number;
  readonly signal?: AbortSignal;
  readonly log?: (line: string) => void;
}

/** `uas worker`: register, heartbeat, pull while there is capacity, run, report. */
export async function runWorker(o: WorkerClientOptions): Promise<void> {
  const call = async (path: string, body: unknown = {}): Promise<Record<string, unknown>> => {
    const res = await fetch(new URL(path, o.url), {
      method: 'POST',
      headers: { authorization: `Bearer ${o.token}`, 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    if (!res.ok) throw Object.assign(new Error(`${path}: HTTP ${res.status}`), { status: res.status });
    return (await res.json()) as Record<string, unknown>;
  };
  const register = async (): Promise<string> => {
    const reg = await call('/api/v1/workers/register', {
      name: o.name,
      capacity: o.capacity ?? 1,
      labels: o.labels ?? [],
    });
    const wid = (reg['worker'] as { id: string }).id;
    o.log?.(`Worker ${o.name} registered (${wid}).`);
    return wid;
  };
  let id = await register();
  const beat = setInterval(
    () => void call(`/api/v1/workers/${id}/heartbeat`).catch(() => undefined),
    o.heartbeatMs ?? 10_000
  );
  let running = 0;
  const work: Promise<void>[] = [];
  try {
    while (!o.signal?.aborted) {
      if (running < (o.capacity ?? 1)) {
        let t: QueuedTask | null = null;
        try {
          t = (await call(`/api/v1/workers/${id}/next`))['task'] as QueuedTask | null;
        } catch (err) {
          const status = (err as { status?: number }).status;
          // 404/410: the server restarted or marked us lost; register again. Else it is down: wait.
          if (status === 404 || status === 410) id = await register().catch(() => id);
          else o.log?.(`Server not reachable (${String(err)}); retrying.`);
        }
        if (t) {
          running++;
          o.log?.(`Task ${t.id}: started.`);
          work.push(
            o.runtime
              .runTask({ task: t.task, ...(t.model !== undefined ? { model: t.model } : {}) })
              .then(
                (r) => ({ ok: r.ok, output: r.finalText, ...(r.error !== undefined ? { error: r.error } : {}) }),
                (err: unknown) => ({ ok: false, output: '', error: String(err) })
              )
              .then((r) => call(`/api/v1/workers/${id}/tasks/${t.id}`, r))
              .then(
                () => o.log?.(`Task ${t.id}: reported.`),
                (err: unknown) => o.log?.(`Task ${t.id}: report failed: ${String(err)}`)
              )
              .finally(() => void running--)
          );
          continue;
        }
      }
      await new Promise((r) => setTimeout(r, o.pollMs ?? 2000));
    }
  } finally {
    clearInterval(beat);
    await Promise.allSettled(work);
  }
}
