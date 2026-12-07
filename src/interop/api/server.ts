/**
 * UAS — Native API server (IP-004).
 *
 * A dependency-free HTTP server (node:http) exposing the core operations over
 * REST, with Server-Sent Events (SSE) for streaming task progress. The server
 * binds **localhost by default** (local-first); a non-local bind requires an
 * explicit `host` and, when `apiKey` is set, a `Authorization: Bearer <key>`
 * header on every request.
 *
 * Endpoints:
 *   GET  /health              — liveness (no auth)
 *   GET  /api/v1/status       — runtime status (providers, counts, cwd)
 *   GET  /api/v1/providers    — registered provider ids + which are remote
 *   GET  /api/v1/hardware     — detected memory, GPUs, CPU, Ollama loaded models
 *   GET  /api/v1/doctor       — health checks (same as `uas doctor`)
 *   GET  /api/v1/cost         — calls, tokens, cost used + policy limits
 *   GET  /api/v1/approvals    — tool calls waiting for the user
 *   POST /api/v1/approvals/:id — decide one ({decision: approve|deny|stop})
 *   GET  /api/v1/models       — models across providers
 *   GET  /api/v1/models/hub   — Local Model Hub: installed + engine models, resources, endpoint
 *   GET  /api/v1/sessions     — list sessions
 *   GET  /api/v1/sessions/:id — read a session
 *   POST /api/v1/tasks        — run a task (JSON body {task, model?, sessionId?})
 *   GET  /api/v1/tasks/:id/stream — SSE stream of a running task's events
 *   GET  /api/v1/memory?query= — search the memory vault
 *   GET  /api/v1/knowledge?query=&topK=&alpha= — hybrid search the knowledge base
 *   POST /api/v1/knowledge/ask — RAG: {query, model?} → grounded answer + citations
 *
 * The SSE stream is the "WS" surface: a long-lived, server-pushed channel that
 * works with plain `fetch`/EventSource and needs no extra dependency.
 */
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { createReadStream, existsSync, statSync } from 'node:fs';
import { extname, join, normalize, resolve, sep } from 'node:path';
import type { AddressInfo } from 'node:net';
import { timingSafeEqual } from 'node:crypto';
import type { AgentResult } from '../../runtime/agent-loop.js';
import { providerEndpoint, type UasRuntime } from '../../runtime/factory.js';
import { isLocalDestination } from '../../security/residency.js';
import { detectHardware } from '../../infrastructure/resource-cost/hardware.js';
import { runDoctorChecks } from '../../runtime/doctor.js';
import type { ApprovalDecision, ApprovalEvent, ApprovalQueue } from './approvals.js';

export interface ApiServerOptions {
  /** The composed runtime to serve. */
  readonly runtime: UasRuntime;
  /** Bind host. Defaults to `127.0.0.1` (localhost). */
  readonly host?: string;
  /** Bind port. 0 lets the OS pick a free port (used by tests). */
  readonly port?: number;
  /** When set, every /api/v1 request requires `Authorization: Bearer <key>`. */
  readonly apiKey?: string;
  /**
   * Optional directory of static files to serve (the built dashboard, M10).
   * When set, non-API GET requests are served from this directory with an SPA
   * fallback to `index.html`. The API remains the source of truth; the static
   * files are read-only and never bypass the auth boundary (only `/health` and
   * the dashboard assets are open).
   */
  readonly staticDir?: string;
  /** Approval queue whose `approver` the runtime uses; enables the dashboard approval gate. */
  readonly approvals?: ApprovalQueue;
}

/** Any HTTP answer means the endpoint is up (no key is sent); undefined = no known endpoint. */
async function isReachable(url: string | undefined): Promise<boolean | undefined> {
  if (url === undefined) return undefined;
  try {
    await fetch(url, { method: 'HEAD', signal: AbortSignal.timeout(2000) });
    return true;
  } catch {
    return false;
  }
}

/** MIME types for the dashboard's static assets. */
const MIME_TYPES: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.map': 'application/json; charset=utf-8',
  '.txt': 'text/plain; charset=utf-8',
};

/** Resolve a request path to a file inside `root`, or null if it escapes it. */
function resolveStaticFile(root: string, urlPath: string): string | null {
  const rel = normalize(urlPath).replace(/^([/\\])+/, '');
  const candidate = resolve(root, rel);
  // Guard against path traversal: the candidate must stay within `root`.
  if (candidate !== root && !candidate.startsWith(root + sep)) return null;
  return candidate;
}

/** A tracked in-flight task and its SSE subscribers. */
interface ActiveTask {
  readonly id: string;
  readonly result: Promise<AgentResult>;
  readonly events: Array<{ type: string; [key: string]: unknown }>;
  readonly listeners: Set<(event: { type: string; [key: string]: unknown }) => void>;
  done: boolean;
  /** Cancels the run (the dashboard's "stop"). */
  readonly abort: AbortController;
}

/** Largest accepted request body. */
const MAX_BODY_BYTES = 1024 * 1024;
/** How long a finished task stays available for stream replay. */
const FINISHED_TASK_TTL_MS = 10 * 60_000;
/** Hosts that only this machine can reach. */
const LOOPBACK = new Set(['127.0.0.1', 'localhost', '::1', '[::1]']);

/** An error that maps to an HTTP status (anything else is a 500). */
class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string
  ) {
    super(message);
  }
}

function hostnameOf(hostHeader: string): string {
  try {
    return new URL(`http://${hostHeader}`).hostname;
  } catch {
    return '';
  }
}

/** Read and parse a JSON object request body (max `MAX_BODY_BYTES`). */
function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on('data', (c: Buffer) => {
      size += c.length;
      if (size > MAX_BODY_BYTES) {
        rejectPromise(new HttpError(413, `Request body over ${MAX_BODY_BYTES} bytes`));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (chunks.length === 0) return resolvePromise({});
      let parsed: unknown;
      try {
        parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch (err) {
        return rejectPromise(new HttpError(400, `Invalid JSON body: ${String(err)}`));
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        return rejectPromise(new HttpError(400, 'JSON body must be an object'));
      }
      resolvePromise(parsed as Record<string, unknown>);
    });
    req.on('error', rejectPromise);
  });
}

function intParam(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const n = Number(value);
  if (!Number.isInteger(n) || n < 0) return undefined;
  return n;
}

function floatParam(value: unknown): number | undefined {
  if (typeof value !== 'string' && typeof value !== 'number') return undefined;
  const n = Number(value);
  if (Number.isNaN(n) || n < 0 || n > 1) return undefined;
  return n;
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}

/**
 * The UAS native API server.
 */
export class UasApiServer {
  private readonly server: Server;
  private readonly runtime: UasRuntime;
  private readonly host: string;
  private readonly port: number;
  private readonly apiKey: string | undefined;
  private readonly staticDir: string | undefined;
  private readonly tasks = new Map<string, ActiveTask>();
  private readonly approvals: ApprovalQueue | undefined;

  constructor(options: ApiServerOptions) {
    this.runtime = options.runtime;
    this.approvals = options.approvals;
    if (this.approvals !== undefined) {
      // A waiting approval shows in its task's stream; "stop" cancels the task.
      this.approvals.onChange = (event: ApprovalEvent) => {
        const taskId = event.type === 'approval' ? event.approval.taskId : event.taskId;
        const active = taskId !== undefined ? this.tasks.get(taskId) : undefined;
        if (active === undefined) return;
        const record = { ...event };
        active.events.push(record);
        for (const listener of active.listeners) listener(record);
      };
      this.approvals.onStop = (taskId) => this.tasks.get(taskId)?.abort.abort();
    }
    this.host = options.host ?? '127.0.0.1';
    this.port = options.port ?? 0;
    this.apiKey = options.apiKey === '' ? undefined : options.apiKey;
    this.staticDir = options.staticDir;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((err) => {
        const status = err instanceof HttpError ? err.status : 500;
        if (!res.headersSent) sendJson(res, status, { error: err instanceof Error ? err.message : String(err) });
        else res.end();
      });
    });
  }

  /** Start listening. Resolves with the bound port. */
  async listen(): Promise<number> {
    // Anyone on the network could run agents on this machine: never without a key.
    if (!LOOPBACK.has(this.host) && this.apiKey === undefined) {
      throw new Error(`Refusing to listen on ${this.host} without an apiKey (only loopback may run keyless)`);
    }
    await new Promise<void>((resolvePromise, rejectPromise) => {
      this.server.once('error', rejectPromise);
      this.server.listen(this.port, this.host, () => resolvePromise());
    });
    const address = this.server.address() as AddressInfo | null;
    return address?.port ?? 0;
  }

  /** Stop the server and close the runtime. */
  async close(): Promise<void> {
    this.approvals?.close();
    for (const task of this.tasks.values()) {
      for (const listener of task.listeners) listener({ type: 'done' });
    }
    await new Promise<void>((resolvePromise) => this.server.close(() => resolvePromise()));
  }

  /** The base URL once listening (e.g. `http://127.0.0.1:5123`). */
  baseUrl(port?: number): string {
    const p = port ?? (this.server.address() as AddressInfo | null)?.port ?? this.port;
    return `http://${this.host}:${p}`;
  }

  private authorized(req: IncomingMessage, path: string): boolean {
    if (this.apiKey === undefined) return true;
    // Only the API needs the key: /health and the dashboard files hold no data,
    // and a browser cannot send a header when it opens the dashboard page.
    if (!path.startsWith('/api/')) return true;
    const given = Buffer.from(req.headers['authorization'] ?? '');
    const expected = Buffer.from(`Bearer ${this.apiKey}`);
    return given.length === expected.length && timingSafeEqual(given, expected);
  }

  /**
   * Browser-attack guard. Without a key, the `Host` must be loopback (stops DNS
   * rebinding). A browser `Origin` must be this same host or loopback (stops a
   * web page posting to the API). A POST must be JSON, so a cross-site page
   * cannot send it without a CORS preflight, which this server never grants.
   */
  private refuseBrowserAttack(req: IncomingMessage, method: string): HttpError | undefined {
    const host = req.headers.host ?? '';
    if (this.apiKey === undefined && !LOOPBACK.has(hostnameOf(host))) {
      return new HttpError(403, `Host "${host}" is not allowed`);
    }
    const origin = req.headers.origin;
    if (origin !== undefined) {
      let originUrl: URL | undefined;
      try {
        originUrl = new URL(origin);
      } catch {
        originUrl = undefined;
      }
      if (originUrl === undefined || (originUrl.host !== host && !LOOPBACK.has(originUrl.hostname))) {
        return new HttpError(403, `Origin "${origin}" is not allowed`);
      }
    }
    if (method === 'POST' && !(req.headers['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
      return new HttpError(415, 'POST bodies must be application/json');
    }
    return undefined;
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const path = url.pathname;
    const method = req.method ?? 'GET';

    const refused = this.refuseBrowserAttack(req, method);
    if (refused !== undefined) return sendJson(res, refused.status, { error: refused.message });

    if (!this.authorized(req, path)) {
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (path === '/health') {
      return sendJson(res, 200, { status: 'ok', uptime: process.uptime() });
    }

    if (path === '/api/v1/status') {
      return sendJson(res, 200, {
        cwd: this.runtime.cwd,
        providers: this.runtime.listProviders(),
        sessions: this.runtime.sessions.listSessions().length,
        tasks: this.runtime.tasks.listTasks().length,
        activeTasks: [...this.tasks.values()].filter((t) => !t.done).length,
      });
    }

    if (path === '/api/v1/providers') {
      const providers = this.runtime.listProviders();
      // Providers whose endpoint is off this machine (an unknown endpoint counts as remote).
      const remote = providers.filter((id) => {
        const url = providerEndpoint(this.runtime.config, id);
        return url === undefined || !isLocalDestination(url);
      });
      const configured = this.runtime.config.providers as Record<string, Record<string, unknown> | undefined>;
      const details = await Promise.all(
        providers.map(async (id) => {
          const endpoint = providerEndpoint(this.runtime.config, id);
          const reachable = await isReachable(endpoint);
          // A hosted provider is only registered when it has a key.
          const auth =
            id === 'ollama'
              ? 'no key needed'
              : typeof configured[id]?.['apiKey'] === 'string'
                ? 'key set (config)'
                : 'key set (environment)';
          return {
            id,
            remote: remote.includes(id),
            auth,
            ...(endpoint !== undefined ? { endpoint } : {}),
            ...(reachable !== undefined ? { reachable } : {}),
          };
        })
      );
      return sendJson(res, 200, { providers, remote, details });
    }

    if (path === '/api/v1/hardware') {
      // Loaded models describe this machine only when Ollama runs here.
      const ollama = this.runtime.listProviders().includes('ollama')
        ? providerEndpoint(this.runtime.config, 'ollama')
        : undefined;
      const local = ollama !== undefined && isLocalDestination(ollama);
      return sendJson(res, 200, await detectHardware(local ? { ollamaUrl: ollama } : {}));
    }

    if (path === '/api/v1/doctor') {
      return sendJson(res, 200, { checks: await runDoctorChecks(this.runtime.config, this.runtime.cwd) });
    }

    if (path === '/api/v1/cost') {
      return sendJson(res, 200, this.runtime.usage());
    }

    if (path === '/api/v1/approvals' && method === 'GET') {
      return sendJson(res, 200, { approvals: this.approvals?.list() ?? [] });
    }

    const approvalMatch = path.match(/^\/api\/v1\/approvals\/([^/]+)$/);
    if (approvalMatch && method === 'POST') {
      const body = await readJsonBody(req);
      const decision = body['decision'];
      if (decision !== 'approve' && decision !== 'deny' && decision !== 'stop') {
        return sendJson(res, 400, { error: '`decision` must be approve, deny, or stop' });
      }
      const done = this.approvals?.decide(decodeURIComponent(approvalMatch[1]!), decision as ApprovalDecision) ?? false;
      return done
        ? sendJson(res, 200, { ok: true })
        : sendJson(res, 404, { error: 'No such approval (already decided or timed out)' });
    }

    if (path === '/api/v1/models') {
      const models = await this.runtime.listModels();
      return sendJson(res, 200, { models });
    }

    if (path === '/api/v1/models/hub') {
      return sendJson(res, 200, await this.runtime.modelHub.overview());
    }

    if (path === '/api/v1/sessions' && method === 'GET') {
      const sessions = this.runtime.sessions.listSessions().map((s) => ({
        id: s.id,
        createdAt: s.createdAt,
        updatedAt: s.updatedAt,
        model: s.model,
        messageCount: s.messages.length,
      }));
      return sendJson(res, 200, { sessions });
    }

    const sessionMatch = path.match(/^\/api\/v1\/sessions\/([^/]+)$/);
    if (sessionMatch && method === 'GET') {
      const session = this.runtime.sessions.getSession(decodeURIComponent(sessionMatch[1]!));
      if (session === undefined) return sendJson(res, 404, { error: 'Session not found' });
      return sendJson(res, 200, { session });
    }

    if (path === '/api/v1/tasks' && method === 'POST') {
      const body = await readJsonBody(req);
      const task = typeof body['task'] === 'string' ? (body['task'] as string) : '';
      if (task === '') return sendJson(res, 400, { error: '`task` is required' });
      const model = typeof body['model'] === 'string' ? (body['model'] as string) : undefined;
      const sessionId = typeof body['sessionId'] === 'string' ? (body['sessionId'] as string) : undefined;
      const active = this.startTask(task, model, sessionId);
      return sendJson(res, 202, { taskId: active.id, stream: `/api/v1/tasks/${active.id}/stream` });
    }

    const streamMatch = path.match(/^\/api\/v1\/tasks\/([^/]+)\/stream$/);
    if (streamMatch && method === 'GET') {
      return this.streamTask(res, decodeURIComponent(streamMatch[1]!));
    }

    if (path === '/api/v1/memory' && method === 'GET') {
      const query = url.searchParams.get('query') ?? '';
      const results = this.runtime.memory.search(query, { limit: 20 });
      return sendJson(res, 200, { results });
    }

    if (path === '/api/v1/knowledge' && method === 'GET') {
      const query = url.searchParams.get('query') ?? '';
      const topK = intParam(url.searchParams.get('topK'));
      const alpha = floatParam(url.searchParams.get('alpha'));
      const results = this.runtime.knowledge.search(query, {
        ...(topK !== undefined ? { topK } : {}),
        ...(alpha !== undefined ? { alpha } : {}),
      });
      return sendJson(res, 200, { results });
    }

    if (path === '/api/v1/knowledge/ask' && method === 'POST') {
      const body = await readJsonBody(req);
      const query = typeof body['query'] === 'string' ? (body['query'] as string) : '';
      if (query === '') return sendJson(res, 400, { error: '`query` is required' });
      const model = typeof body['model'] === 'string' ? (body['model'] as string) : undefined;
      if (model === undefined) return sendJson(res, 400, { error: '`model` is required' });
      const topK = intParam(body['topK']);
      const result = await this.runtime.knowledge.ask(query, this.runtime.engine, model, {
        ...(topK !== undefined ? { topK } : {}),
      });
      return sendJson(res, 200, { answer: result.answer, citations: result.citations });
    }

    if (path === '/api/v1/prompts' && method === 'GET') {
      const prompts = this.runtime.prompts.list().map((t) => ({
        id: t.id,
        name: t.name,
        version: t.version,
        variables: t.variables,
        ...(t.description !== undefined ? { description: t.description } : {}),
        createdAt: t.createdAt,
      }));
      return sendJson(res, 200, { prompts });
    }

    const promptMatch = path.match(/^\/api\/v1\/prompts\/([^/]+)$/);
    if (promptMatch && method === 'GET') {
      const name = decodeURIComponent(promptMatch[1]!);
      const version = url.searchParams.get('version') ?? undefined;
      const template = this.runtime.prompts.get(name, version);
      if (template === undefined) return sendJson(res, 404, { error: `Prompt '${name}' not found` });
      return sendJson(res, 200, { prompt: template });
    }

    if (path === '/api/v1/prompts/scan' && method === 'POST') {
      const body = await readJsonBody(req);
      const text = typeof body['text'] === 'string' ? (body['text'] as string) : '';
      if (text === '') return sendJson(res, 400, { error: '`text` is required' });
      const report = this.runtime.prompts.scan(text);
      return sendJson(res, 200, { blocked: report.blocked, findings: report.findings });
    }

    // Static files (the built dashboard, M10). Only GET, only when a static
    // directory is configured, and only for non-API paths (an unknown API
    // path is a JSON 404, never the SPA page).
    if (this.staticDir !== undefined && method === 'GET' && !path.startsWith('/api/')) {
      if (this.serveStatic(res, path)) return;
    }

    return sendJson(res, 404, { error: `Not found: ${method} ${path}` });
  }

  /**
   * Serve a static file from `staticDir` for `path`, with an SPA fallback to
   * `index.html`. Returns true when a response was sent.
   */
  private serveStatic(res: ServerResponse, path: string): boolean {
    if (this.staticDir === undefined) return false;
    const root = resolve(this.staticDir);
    if (!existsSync(root) || !statSync(root).isDirectory()) return false;

    // A direct file (e.g. /assets/index-abc.js) is served as-is.
    const direct = resolveStaticFile(root, path);
    if (direct !== null && existsSync(direct) && statSync(direct).isFile()) {
      return this.sendFile(res, direct);
    }

    // SPA fallback: any other path serves index.html (client-side routing).
    const index = join(root, 'index.html');
    if (existsSync(index)) return this.sendFile(res, index);
    return false;
  }

  private sendFile(res: ServerResponse, file: string): boolean {
    const type = MIME_TYPES[extname(file).toLowerCase()] ?? 'application/octet-stream';
    res.writeHead(200, { 'content-type': type });
    // A file removed between stat and read must not crash the server.
    createReadStream(file)
      .on('error', () => res.destroy())
      .pipe(res);
    return true;
  }

  private startTask(task: string, model: string | undefined, sessionId: string | undefined): ActiveTask {
    const id = `task_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
    const abort = new AbortController();
    const run = (): Promise<AgentResult> =>
      this.runtime.runTask({
        task,
        signal: abort.signal,
        ...(model !== undefined ? { model } : {}),
        ...(sessionId !== undefined ? { sessionId } : {}),
        onEvent: (event) => {
          const record =
            event.type === 'iteration'
              ? { type: 'iteration', iteration: event.iteration, toolCalls: [...event.toolCalls] }
              : { type: 'result', result: event.result };
          active.events.push(record);
          for (const listener of active.listeners) listener(record);
          if (event.type === 'result') active.done = true;
        },
      });
    const active: ActiveTask = {
      id,
      events: [],
      listeners: new Set(),
      done: false,
      abort,
      // Approvals asked during this run name this task.
      result: this.approvals !== undefined ? this.approvals.runFor(id, run) : run(),
    };
    this.tasks.set(id, active);
    // A finished task stays replayable for a while, then is dropped. A task that
    // throws ends its stream with an error result instead of an unhandled rejection.
    const forget = (): void => void setTimeout(() => this.tasks.delete(id), FINISHED_TASK_TTL_MS).unref();
    active.result.then(forget, (err: unknown) => {
      const record = { type: 'result', result: { ok: false, stopReason: 'error', error: String(err) } };
      active.events.push(record);
      active.done = true;
      for (const listener of active.listeners) listener(record);
      forget();
    });
    return active;
  }

  private streamTask(res: ServerResponse, id: string): void {
    const active = this.tasks.get(id);
    if (active === undefined) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Task not found' }));
      return;
    }
    res.writeHead(200, {
      'content-type': 'text/event-stream',
      'cache-control': 'no-cache',
      connection: 'keep-alive',
    });
    // Replay events already emitted, then follow live ones.
    const send = (event: { type: string; [key: string]: unknown }) => {
      res.write(`data: ${JSON.stringify(event)}\n\n`);
    };
    for (const event of active.events) send(event);
    if (active.done) {
      res.write(`event: done\ndata: {}\n\n`);
      res.end();
      return;
    }
    const listener = (event: { type: string; [key: string]: unknown }) => {
      send(event);
      if (event.type === 'result') {
        res.write(`event: done\ndata: {}\n\n`);
        res.end();
      }
    };
    active.listeners.add(listener);
    res.on('close', () => active.listeners.delete(listener));
  }
}

/** Create and start an API server. */
export async function startApiServer(options: ApiServerOptions): Promise<{ server: UasApiServer; port: number }> {
  const server = new UasApiServer(options);
  const port = await server.listen();
  return { server, port };
}
