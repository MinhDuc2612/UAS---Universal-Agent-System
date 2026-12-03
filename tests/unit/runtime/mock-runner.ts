/**
 * UAS — Mock subagent runner for orchestration tests (M5).
 *
 * A deterministic `SubAgentRunner` for fan-out/orchestrator tests: no network,
 * no live keys. Records concurrency (max simultaneous in-flight `run` calls)
 * and supports per-task outcomes + artificial delay for concurrency assertions.
 */
import type { SubAgentResult, SubAgentRunner } from '../../../src/runtime/orchestration/types.js';

export interface MockRunnerOptions {
  /**
   * Map of task → outcome. A task not in the map succeeds with output
   * `ok:<task>`. A value of `throw` makes the run reject.
   */
  readonly outcomes?: Record<string, 'ok' | 'fail' | 'throw'>;
  /** Delay each run by this many ms (for concurrency assertions). */
  readonly delayMs?: number;
  /** Records the max number of concurrently in-flight runs. */
}

export interface MockRunner extends SubAgentRunner {
  /** The maximum number of simultaneously in-flight `run` calls. */
  readonly maxConcurrent: () => number;
  /** The tasks that were run, in launch order. */
  readonly launched: () => readonly string[];
}

export function mockRunner(options: MockRunnerOptions = {}): MockRunner {
  let active = 0;
  let peak = 0;
  const launched: string[] = [];

  const runner: MockRunner = {
    async run(task: string): Promise<SubAgentResult> {
      launched.push(task);
      active += 1;
      peak = Math.max(peak, active);
      try {
        if (options.delayMs !== undefined) {
          await new Promise((resolve) => setTimeout(resolve, options.delayMs));
        }
        const outcome = options.outcomes?.[task] ?? 'ok';
        if (outcome === 'throw') {
          throw new Error(`mockRunner: task "${task}" threw`);
        }
        if (outcome === 'fail') {
          return { ok: false, output: '', error: `mockRunner: task "${task}" failed` };
        }
        return { ok: true, output: `ok:${task}`, iterations: 1, usage: { inputTokens: 10, outputTokens: 5 } };
      } finally {
        active -= 1;
      }
    },
    maxConcurrent: () => peak,
    launched: () => launched,
  };
  return runner;
}
