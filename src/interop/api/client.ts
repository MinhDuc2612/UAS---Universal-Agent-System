/**
 * UAS — Native API typed SDK (IP-004).
 *
 * A typed client for the UAS native API server. It wraps `fetch` (Node 22
 * global) and returns fully-typed results. Streaming is exposed as an
 * `AsyncIterable` of SSE events, so callers can `for await` over a task's
 * progress.
 *
 * The SDK is the "typed SDK generated" deliverable: the types here mirror the
 * server's wire format exactly, so a consumer compiling against them is
 * guaranteed to match the server contract.
 */
import type { AgentResult } from '../../runtime/agent-loop.js';
import type { ModelInfo, UasId } from '../../intelligence/providers/interface.js';

export interface UasSdkOptions {
  /** Base URL, e.g. `http://127.0.0.1:5123`. */
  readonly baseUrl: string;
  /** Bearer token for non-local servers. */
  readonly apiKey?: string;
  /** Injectable fetch (defaults to global `fetch`). */
  readonly fetch?: typeof fetch;
}

/** A tracked task handle. */
export interface TaskHandle {
  readonly taskId: UasId;
  /** The SSE stream path for this task. */
  readonly stream: string;
}

export interface SessionSummary {
  id: UasId;
  createdAt: number;
  updatedAt: number;
  model?: UasId;
  messageCount: number;
}

export interface StatusInfo {
  cwd: string;
  providers: readonly UasId[];
  sessions: number;
  tasks: number;
  activeTasks: number;
}

export interface MemoryHit {
  memory: { id: UasId; title: string; kind: string; scope: string };
  score: number;
  excerpt: string;
}

/** A streaming progress event from a task. */
export type TaskStreamEvent =
  | { readonly type: 'iteration'; readonly iteration: number; readonly toolCalls: readonly string[] }
  | { readonly type: 'result'; readonly result: AgentResult }
  | { readonly type: 'done' };

/**
 * The typed UAS API client.
 */
export class UasClient {
  private readonly baseUrl: string;
  private readonly apiKey: string | undefined;
  private readonly fetch: typeof fetch;

  constructor(options: UasSdkOptions) {
    this.baseUrl = options.baseUrl.replace(/\/$/, '');
    this.apiKey = options.apiKey;
    this.fetch = options.fetch ?? fetch;
  }

  private headers(extra?: Record<string, string>): Record<string, string> {
    const h: Record<string, string> = { 'content-type': 'application/json', ...(extra ?? {}) };
    if (this.apiKey !== undefined) h['authorization'] = `Bearer ${this.apiKey}`;
    return h;
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetch(`${this.baseUrl}${path}`, { headers: this.headers() });
    if (!res.ok) throw new Error(`UAS API ${res.status} on ${path}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetch(`${this.baseUrl}${path}`, {
      method: 'POST',
      headers: this.headers(),
      body: JSON.stringify(body),
    });
    if (!res.ok) throw new Error(`UAS API ${res.status} on ${path}: ${await res.text()}`);
    return (await res.json()) as T;
  }

  /** Liveness check. */
  health(): Promise<{ status: string; uptime: number }> {
    return this.get('/health');
  }

  /** Runtime status (providers, counts, cwd). */
  status(): Promise<StatusInfo> {
    return this.get('/api/v1/status');
  }

  /** Registered provider ids. */
  providers(): Promise<{ providers: readonly UasId[] }> {
    return this.get('/api/v1/providers');
  }

  /** Models across providers. */
  models(): Promise<{ models: readonly ModelInfo[] }> {
    return this.get('/api/v1/models');
  }

  /** List sessions. */
  sessions(): Promise<{ sessions: readonly SessionSummary[] }> {
    return this.get('/api/v1/sessions');
  }

  /** Read a session by id. */
  session(id: UasId): Promise<{ session: unknown }> {
    return this.get(`/api/v1/sessions/${encodeURIComponent(id)}`);
  }

  /** Start a task. Returns a handle; use `stream()` to follow progress. */
  runTask(body: { task: string; model?: UasId; sessionId?: UasId }): Promise<TaskHandle> {
    return this.post('/api/v1/tasks', body);
  }

  /** Search the memory vault. */
  memory(query: string): Promise<{ results: readonly MemoryHit[] }> {
    return this.get(`/api/v1/memory?query=${encodeURIComponent(query)}`);
  }

  /**
   * Stream a task's progress as SSE events. Yields `iteration` events as they
   * happen, then a final `result` event, then a `done` sentinel.
   */
  async *streamTask(taskId: UasId): AsyncIterable<TaskStreamEvent> {
    const res = await this.fetch(`${this.baseUrl}/api/v1/tasks/${encodeURIComponent(taskId)}/stream`, {
      headers: this.headers(),
    });
    if (!res.ok || res.body === null) {
      throw new Error(`UAS API ${res.status} streaming task ${taskId}`);
    }
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        let sep: number;
        while ((sep = buffer.indexOf('\n\n')) !== -1) {
          const frame = buffer.slice(0, sep);
          buffer = buffer.slice(sep + 2);
          const dataLine = frame.split('\n').find((l) => l.startsWith('data:'));
          if (dataLine === undefined) continue;
          const payload = dataLine.slice(5).trim();
          if (payload === '' || payload === '{}') {
            yield { type: 'done' };
            continue;
          }
          yield JSON.parse(payload) as TaskStreamEvent;
        }
      }
    } finally {
      reader.releaseLock();
    }
  }
}

/** Create a typed UAS API client. */
export function createUasClient(options: UasSdkOptions): UasClient {
  return new UasClient(options);
}
