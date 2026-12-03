/**
 * UAS — Fan-out + barriers (RT-006) with concurrency capping (RT-009).
 *
 * `fanOut` runs N subagent tasks in parallel, bounded by a concurrency cap,
 * and returns when all have settled (the barrier). A standalone `Barrier`
 * class is exported for explicit synchronization points.
 *
 * Security: subagents inherit the caller's permission scope — the runner is
 * passed through untouched and never granted extra privileges (no escalation).
 */
import type { SubAgentResult, SubAgentRunner } from './types.js';

/**
 * A counting barrier: `arrive` N times, then `wait` resolves (RT-006).
 * Re-usable: `reset` re-arms it for a new count.
 */
export class Barrier {
  private count = 0;
  private metPromise: Promise<void>;
  private resolveMet: () => void;

  constructor(readonly size: number) {
    this.count = size;
    let resolve: () => void = () => {};
    this.metPromise = new Promise<void>((r) => {
      resolve = r;
    });
    this.resolveMet = resolve;
    // A zero-size barrier is already met.
    if (size <= 0) this.resolveMet();
  }

  /** The number of arrivals still outstanding. */
  get remaining(): number {
    return this.count;
  }

  /** True once all `size` arrivals have been recorded. */
  get isMet(): boolean {
    return this.count <= 0;
  }

  /** Record one arrival. Resolves when the barrier is met. */
  arrive(): Promise<void> {
    this.count -= 1;
    if (this.count <= 0) this.resolveMet();
    return this.metPromise;
  }

  /** Resolve when the barrier is met (immediately if already met). */
  wait(): Promise<void> {
    return this.metPromise;
  }

  /** Re-arm the barrier for a new count. */
  reset(size: number = this.size): void {
    this.count = size;
    let resolve: () => void = () => {};
    this.metPromise = new Promise<void>((r) => {
      resolve = r;
    });
    this.resolveMet = resolve;
    if (size <= 0) this.resolveMet();
  }
}

export interface FanOutOptions {
  /** The subagent runner (RT-006). */
  readonly runner: SubAgentRunner;
  /** The tasks to run in parallel. */
  readonly tasks: readonly string[];
  /** Max concurrent subagents (RT-009). Defaults to `tasks.length`. */
  readonly maxConcurrency?: number;
  /**
   * Stop launching new work once any subagent fails (default true). Already-
   * running subagents are allowed to finish.
   */
  readonly failFast?: boolean;
  /** Per-subagent progress hook (observability). */
  readonly onSettled?: (index: number, result: SubAgentResult) => void;
}

/**
 * Run N subagent tasks in parallel under a concurrency cap and barrier on
 * completion (RT-006, RT-009). Results are aligned with `options.tasks` by
 * index. A subagent that throws is captured as a failed `SubAgentResult` —
 * `fanOut` itself does not throw for subagent failures.
 */
export async function fanOut(options: FanOutOptions): Promise<{
  readonly ok: boolean;
  readonly results: readonly SubAgentResult[];
}> {
  const { runner, tasks } = options;
  const failFast = options.failFast ?? true;
  const cap = Math.max(1, Math.min(options.maxConcurrency ?? tasks.length, Math.max(1, tasks.length)));

  const results: SubAgentResult[] = new Array(tasks.length);
  const barrier = new Barrier(tasks.length);
  let active = 0;
  let started = 0;
  let anyFailed = false;

  const settle = (index: number, result: SubAgentResult): void => {
    results[index] = result;
    if (!result.ok) anyFailed = true;
    active -= 1;
    options.onSettled?.(index, result);
    void barrier.arrive();
    // A slot just freed up — launch the next ready task (if any).
    drain();
  };

  /**
   * Launch ready tasks while there is capacity and work left. With `failFast`,
   * once a failure is recorded no new task is launched (running tasks still
   * finish); the remaining unlaunched tasks are settled as `skipped` so the
   * barrier is always met (no deadlock). `drain` is non-reentrant: it is called
   * from the synchronous `settle` path, so a single call launches every task
   * that currently fits.
   */
  const drain = (): void => {
    while (started < tasks.length && active < cap) {
      if (failFast && anyFailed) {
        for (let i = started; i < tasks.length; i++) {
          const skipped: SubAgentResult = { ok: false, output: '', error: 'skipped (failFast)' };
          results[i] = skipped;
          options.onSettled?.(i, skipped);
          void barrier.arrive();
        }
        started = tasks.length;
        return;
      }
      const task = tasks[started];
      if (task === undefined) break;
      const index = started;
      started += 1;
      active += 1;
      Promise.resolve()
        .then(() => runner.run(task))
        .then((result) => settle(index, result))
        .catch((err) => settle(index, { ok: false, output: '', error: String(err) }));
    }
  };

  // Kick off the initial wave.
  drain();

  // The barrier resolves only when every task has settled.
  await barrier.wait();

  return { ok: !anyFailed, results };
}
