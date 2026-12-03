/**
 * UAS — Fan-out + barrier tests (RT-006, RT-009).
 */
import { describe, expect, it } from 'vitest';
import { Barrier, fanOut } from '../../../src/runtime/orchestration/fan-out.js';
import { mockRunner } from './mock-runner.js';

describe('Barrier (RT-006)', () => {
  it('resolves after N arrivals', async () => {
    const barrier = new Barrier(3);
    expect(barrier.isMet).toBe(false);
    expect(barrier.remaining).toBe(3);
    // Fire all arrivals; the barrier resolves only after the 3rd.
    const p1 = barrier.arrive();
    const p2 = barrier.arrive();
    const p3 = barrier.arrive();
    expect(barrier.isMet).toBe(true);
    expect(barrier.remaining).toBe(0);
    await Promise.all([p1, p2, p3]);
  });

  it('does not resolve before all arrivals', async () => {
    const barrier = new Barrier(3);
    let resolved = false;
    void barrier.wait().then(() => {
      resolved = true;
    });
    void barrier.arrive();
    void barrier.arrive();
    // Two of three — not met yet.
    expect(barrier.isMet).toBe(false);
    expect(resolved).toBe(false);
    void barrier.arrive();
    // Yield to let the promise resolve.
    await new Promise((r) => setTimeout(r, 0));
    expect(resolved).toBe(true);
  });

  it('wait resolves immediately when already met', async () => {
    const barrier = new Barrier(1);
    await barrier.arrive();
    await expect(barrier.wait()).resolves.toBeUndefined();
  });

  it('reset re-arms the barrier', async () => {
    const barrier = new Barrier(2);
    void barrier.arrive();
    void barrier.arrive();
    expect(barrier.isMet).toBe(true);
    barrier.reset(2);
    expect(barrier.isMet).toBe(false);
    expect(barrier.remaining).toBe(2);
    // Re-arm works: two more arrivals meet it again.
    void barrier.arrive();
    void barrier.arrive();
    expect(barrier.isMet).toBe(true);
  });
});

describe('fanOut (RT-006, RT-009)', () => {
  it('runs N tasks in parallel and returns aligned results', async () => {
    const runner = mockRunner();
    const { ok, results } = await fanOut({
      runner,
      tasks: ['a', 'b', 'c', 'd'],
    });
    expect(ok).toBe(true);
    expect(results).toHaveLength(4);
    expect(results.map((r) => r.output)).toEqual(['ok:a', 'ok:b', 'ok:c', 'ok:d']);
  });

  it('caps concurrency at the configured max (RT-009)', async () => {
    const runner = mockRunner({ delayMs: 15 });
    const { ok } = await fanOut({
      runner,
      tasks: ['a', 'b', 'c', 'd', 'e', 'f'],
      maxConcurrency: 2,
    });
    expect(ok).toBe(true);
    // Never more than 2 in flight at once.
    expect(runner.maxConcurrent()).toBeLessThanOrEqual(2);
    // But it did use the cap (at least 2 ran concurrently).
    expect(runner.maxConcurrent()).toBeGreaterThanOrEqual(2);
  });

  it('caps concurrency even when max exceeds task count', async () => {
    const runner = mockRunner();
    const { ok } = await fanOut({ runner, tasks: ['a', 'b'], maxConcurrency: 10 });
    expect(ok).toBe(true);
    expect(runner.maxConcurrent()).toBeLessThanOrEqual(2);
  });

  it('captures a throwing subagent as a failed result (no throw)', async () => {
    const runner = mockRunner({ outcomes: { b: 'throw' } });
    const { ok, results } = await fanOut({ runner, tasks: ['a', 'b', 'c'] });
    expect(ok).toBe(false);
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.error).toContain('threw');
    // Siblings still complete.
    expect(results[0]?.ok).toBe(true);
    expect(results[2]?.ok).toBe(true);
  });

  it('failFast stops launching after a failure (RT-009)', async () => {
    // Task 'a' fails immediately; 'b'/'c' are slow. With failFast, b and c
    // should NOT be launched after a fails.
    const runner = mockRunner({
      outcomes: { a: 'fail' },
      delayMs: 20,
    });
    const { ok, results } = await fanOut({
      runner,
      tasks: ['a', 'b', 'c'],
      maxConcurrency: 1,
      failFast: true,
    });
    expect(ok).toBe(false);
    // 'a' ran and failed; 'b' and 'c' were never launched (settled as skipped).
    expect(results[0]?.ok).toBe(false);
    expect(results[1]?.ok).toBe(false);
    expect(results[1]?.error).toContain('skipped');
    expect(results[2]?.ok).toBe(false);
    expect(results[2]?.error).toContain('skipped');
    expect(runner.launched()).toEqual(['a']);
  });

  it('without failFast, all tasks run despite a failure', async () => {
    const runner = mockRunner({ outcomes: { a: 'fail' } });
    const { ok, results } = await fanOut({ runner, tasks: ['a', 'b', 'c'], failFast: false });
    expect(ok).toBe(false);
    expect(results).toHaveLength(3);
    expect(results[1]?.ok).toBe(true);
    expect(results[2]?.ok).toBe(true);
  });

  it('handles an empty task list', async () => {
    const runner = mockRunner();
    const { ok, results } = await fanOut({ runner, tasks: [] });
    expect(ok).toBe(true);
    expect(results).toHaveLength(0);
  });

  it('invokes onSettled per subagent', async () => {
    const settled: number[] = [];
    const runner = mockRunner();
    await fanOut({
      runner,
      tasks: ['a', 'b'],
      onSettled: (index) => settled.push(index),
    });
    expect(settled.sort()).toEqual([0, 1]);
  });
});
