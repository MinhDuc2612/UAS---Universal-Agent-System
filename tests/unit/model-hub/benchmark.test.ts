/** LMH-007: benchmark models on speed, quality and cost. */
import { describe, expect, it } from 'vitest';
import { benchmark, parseBenchCases, DEFAULT_BENCH_CASES } from '../../../src/intelligence/model-hub/index.js';
import type { ChatRequest, ChatResponse } from '../../../src/intelligence/providers/interface.js';

/** A fake engine: each model answers in a set time, for a set price, with a set text. */
function fakeEngine(models: Record<string, { ms: number; usd: number; text?: string }>) {
  let clock = 0;
  let spent = 0;
  const calls: ChatRequest[] = [];
  const engine = {
    async chat(request: ChatRequest): Promise<ChatResponse> {
      calls.push(request);
      const m = models[request.model];
      if (m?.text === undefined) throw new Error(`no model ${request.model}`);
      clock += m.ms;
      spent += m.usd;
      return {
        model: request.model,
        content: [{ type: 'text', text: m.text }],
        stopReason: 'end',
        usage: { inputTokens: 20, outputTokens: 10 },
      };
    },
  };
  return { engine, calls, now: () => clock, cost: () => spent };
}

const CASES = [
  { prompt: 'What is 17 * 23?', expect: '\\b391\\b' },
  { prompt: 'Say 391 again', expect: '391' },
  { prompt: 'Say hi' }, // no check: counts for speed, not quality
];

describe('LMH-007: benchmark', () => {
  it('measures each model and ranks the best first (quality, then speed)', async () => {
    const f = fakeEngine({
      slow: { ms: 400, usd: 0.002, text: 'It is 391.' },
      wrong: { ms: 50, usd: 0, text: 'about 400' },
      fast: { ms: 100, usd: 0, text: '391' },
      broken: { ms: 0, usd: 0 },
    });
    const rows = await benchmark(f.engine, ['slow', 'wrong', 'fast', 'broken'], CASES, { now: f.now, cost: f.cost });

    expect(rows.map((r) => r.model)).toEqual(['fast', 'slow', 'wrong', 'broken']);
    const [fast, slow, wrong, broken] = rows;
    expect(fast).toMatchObject({
      calls: 3,
      errors: 0,
      passed: 2,
      scored: 2,
      avgMs: 100,
      tokensPerSec: 100,
      costUsd: 0,
    });
    expect(fast).toMatchObject({ inputTokens: 60, outputTokens: 30 });
    expect(slow).toMatchObject({ passed: 2, avgMs: 400, tokensPerSec: 25 });
    expect(slow!.costUsd).toBeCloseTo(0.006);
    expect(wrong).toMatchObject({ passed: 0, scored: 2, avgMs: 50 });
    expect(broken).toMatchObject({ calls: 3, errors: 3, passed: 0, avgMs: 0, firstError: 'no model broken' });
  });

  it('warms each model up first, and does not count the warm-up', async () => {
    const f = fakeEngine({ m: { ms: 1000, usd: 1, text: '391' } });
    const [row] = await benchmark(f.engine, ['m'], CASES.slice(0, 1), { now: f.now, cost: f.cost });
    expect(f.calls).toHaveLength(2);
    expect(f.calls[0]).toMatchObject({ model: 'm', maxTokens: 1 });
    expect(row).toMatchObject({ calls: 1, avgMs: 1000, costUsd: 1 });
  });

  it('has built-in cases that all carry a check', () => {
    expect(DEFAULT_BENCH_CASES.length).toBeGreaterThan(0);
    expect(() => parseBenchCases(DEFAULT_BENCH_CASES)).not.toThrow();
    expect(DEFAULT_BENCH_CASES.every((c) => c.expect !== undefined)).toBe(true);
  });

  it('parseBenchCases checks a cases file', () => {
    expect(parseBenchCases([{ prompt: 'p', expect: 'x' }, { prompt: 'q' }])).toEqual([
      { prompt: 'p', expect: 'x' },
      { prompt: 'q' },
    ]);
    expect(() => parseBenchCases({})).toThrow(/list/);
    expect(() => parseBenchCases([])).toThrow(/list/);
    expect(() => parseBenchCases([{ expect: 'x' }])).toThrow(/case 1/);
    expect(() => parseBenchCases([{ prompt: 'p', expect: '(' }])).toThrow(/case 1/);
  });
});
