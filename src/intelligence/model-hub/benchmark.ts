/**
 * UAS — Model benchmarks (LMH-007).
 *
 * Send the same prompts to each model, one call at a time, and compare them:
 * speed (mean time per answer, output tokens per second), quality (answers
 * that match the case's `expect` regex) and cost (how far the spend meter
 * moved). Each model first gets one warm-up call that is not counted, so a
 * local model's load time does not count as its speed.
 */
import type { InferenceEngine } from '../../runtime/agent-loop.js';

/** One prompt. `expect` is a case-insensitive regex a good answer matches. */
export interface BenchCase {
  readonly prompt: string;
  readonly expect?: string;
}

/** One model's numbers. `scored` = cases with an `expect`. */
export interface BenchResult {
  readonly model: string;
  readonly calls: number;
  readonly errors: number;
  readonly passed: number;
  readonly scored: number;
  /** Mean ms per answered call (0 when none answered). */
  readonly avgMs: number;
  readonly tokensPerSec: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  readonly firstError?: string;
}

export interface BenchOptions {
  /** Clock in ms. Default: `performance.now`. */
  readonly now?: () => number;
  /** USD spent so far (e.g. the runtime budget meter). Default: always 0. */
  readonly cost?: () => number;
  readonly maxTokens?: number;
}

/** Built-in cases: arithmetic, a word task, and following a format. */
export const DEFAULT_BENCH_CASES: readonly BenchCase[] = [
  { prompt: 'What is 17 * 23? Reply with the number only.', expect: '\\b391\\b' },
  { prompt: 'Write the word "stressed" backwards. Reply with that word only.', expect: '\\bdesserts\\b' },
  { prompt: 'Reply with JSON only: an object with the key "ok" set to true.', expect: '"ok"\\s*:\\s*true' },
];

function isRegex(s: string): boolean {
  try {
    new RegExp(s);
    return true;
  } catch {
    return false;
  }
}

/** Check a cases file: `[{ "prompt": text, "expect"?: regex }]`. */
export function parseBenchCases(raw: unknown): BenchCase[] {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new Error('cases must be a non-empty list: [{ "prompt": text, "expect"?: regex }]');
  }
  return raw.map((c: unknown, i) => {
    const { prompt, expect } = (typeof c === 'object' && c !== null ? c : {}) as Record<string, unknown>;
    if (
      typeof prompt !== 'string' ||
      prompt === '' ||
      (expect !== undefined && (typeof expect !== 'string' || !isRegex(expect)))
    ) {
      throw new Error(`case ${i + 1}: give { "prompt": text, "expect"?: regex }`);
    }
    return { prompt, ...(expect !== undefined ? { expect } : {}) };
  });
}

const ask = (text: string) => [{ role: 'user' as const, content: [{ type: 'text' as const, text }] }];

/** Run every case on every model, then rank: most passed first, then fastest. */
export async function benchmark(
  engine: InferenceEngine,
  models: readonly string[],
  cases: readonly BenchCase[],
  options: BenchOptions = {}
): Promise<BenchResult[]> {
  const now = options.now ?? (() => performance.now());
  const cost = options.cost ?? (() => 0);
  const maxTokens = options.maxTokens ?? 1024;
  const scored = cases.filter((c) => c.expect !== undefined).length;
  const rows: BenchResult[] = [];
  for (const model of models) {
    // Warm-up: loads a local model. A failure shows again in the timed calls.
    await engine.chat({ model, messages: ask(cases[0]?.prompt ?? 'hi'), maxTokens: 1 }).catch(() => undefined);
    const spentBefore = cost();
    let errors = 0;
    let passed = 0;
    let ms = 0;
    let inputTokens = 0;
    let outputTokens = 0;
    let firstError: string | undefined;
    for (const c of cases) {
      const start = now();
      try {
        const r = await engine.chat({ model, messages: ask(c.prompt), maxTokens });
        ms += now() - start;
        inputTokens += r.usage.inputTokens;
        outputTokens += r.usage.outputTokens;
        const text = r.content.flatMap((b) => (b.type === 'text' ? [b.text] : [])).join('');
        if (c.expect !== undefined && new RegExp(c.expect, 'i').test(text)) passed++;
      } catch (err) {
        errors++;
        firstError ??= err instanceof Error ? err.message : String(err);
      }
    }
    const answered = cases.length - errors;
    rows.push({
      model,
      calls: cases.length,
      errors,
      passed,
      scored,
      avgMs: answered > 0 ? ms / answered : 0,
      tokensPerSec: ms > 0 ? outputTokens / (ms / 1000) : 0,
      inputTokens,
      outputTokens,
      costUsd: cost() - spentBefore,
      ...(firstError !== undefined ? { firstError } : {}),
    });
  }
  const score = (r: BenchResult): number => (r.scored > 0 ? r.passed / r.scored : 0);
  const answers = (r: BenchResult): number => (r.errors < r.calls ? 1 : 0);
  return rows.sort((a, b) => score(b) - score(a) || answers(b) - answers(a) || a.avgMs - b.avgMs);
}
