import type { ModelHub } from '../../intelligence/model-hub/model-hub.js';

export interface OllamaPullStatus {
  readonly state: 'downloading' | 'done' | 'error';
  readonly received: number;
  readonly total?: number;
  readonly error?: string;
}

interface Pull {
  readonly controller: AbortController;
  readonly complete: Promise<void>;
}

/** One tracked download per Ollama model id. */
export class OllamaPulls {
  private readonly pulls = new Map<string, Pull>();
  private readonly statuses = new Map<string, OllamaPullStatus>();

  constructor(private readonly hub: ModelHub) {}

  start(id: string): OllamaPullStatus {
    const current = this.pulls.get(id);
    if (current !== undefined) return this.status(id);
    const controller = new AbortController();
    this.statuses.set(id, { state: 'downloading', received: 0 });
    const complete = this.hub
      .pull(id, {
        signal: controller.signal,
        onProgress: ({ received, total, done }) => {
          this.statuses.set(id, {
            state: done ? 'done' : 'downloading',
            received,
            ...(total !== undefined ? { total } : {}),
          });
        },
      })
      .then(() => {
        const current = this.statuses.get(id);
        this.statuses.set(id, {
          state: 'done',
          received: current?.received ?? 0,
          ...(current?.total !== undefined ? { total: current.total } : {}),
        });
      })
      .catch((err: unknown) => {
        this.statuses.set(id, {
          state: 'error',
          received: this.statuses.get(id)?.received ?? 0,
          error: err instanceof Error ? err.message : String(err),
        });
      })
      .finally(() => this.pulls.delete(id));
    this.pulls.set(id, { controller, complete });
    return this.status(id);
  }

  status(id: string): OllamaPullStatus {
    return this.statuses.get(id) ?? { state: 'error', received: 0, error: 'Unknown download' };
  }

  async close(): Promise<void> {
    for (const pull of this.pulls.values()) pull.controller.abort();
    await Promise.all([...this.pulls.values()].map((pull) => pull.complete));
  }
}
