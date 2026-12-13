/**
 * UAS — Simulation (RT-013).
 *
 * A dry run uses the real model and agent loop, but changes nothing: a call
 * that only reads files runs (so the model plans on real data); any other
 * call (write, edit, bash, an MCP tool) is checked against the policy and
 * described, not run. Mock tools swap a tool's result for canned answers
 * (`uas run --mock mocks.json`), e.g. "3 tests failed" without running them.
 * Either way the run leaves a trace that `uas replay --run` (RT-014) replays
 * the same way every time.
 */
import { ToolExecutor, type Executor, type ToolResult } from './tool-executor.js';

/** One canned answer. `ok` defaults to true. */
export interface MockAnswer {
  readonly output: string;
  readonly ok?: boolean;
  readonly error?: string;
}

/** Canned answers per tool name, in call order; the last one repeats. */
export type Mocks = Readonly<Record<string, readonly MockAnswer[]>>;

function answer(a: unknown): MockAnswer | undefined {
  if (typeof a === 'string') return { ok: true, output: a };
  if (typeof a !== 'object' || a === null || Array.isArray(a)) return undefined;
  const { output, ok = true, error } = a as Record<string, unknown>;
  if (typeof output !== 'string' || typeof ok !== 'boolean') return undefined;
  if (error !== undefined && typeof error !== 'string') return undefined;
  return { ok, output, ...(error !== undefined ? { error } : {}) };
}

/**
 * Check a mocks file: `{ "tool": answer | answer[] }`, where an answer is a
 * text or `{ "output": text, "ok"?: bool, "error"?: text }`.
 */
export function parseMocks(raw: unknown): Mocks {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    throw new Error('mocks must be a JSON object: { "tool": answer }');
  }
  // fromEntries defines own properties, so a "__proto__" key cannot reach the prototype.
  return Object.fromEntries(
    Object.entries(raw).map(([tool, v]) => {
      const answers = (Array.isArray(v) ? v : [v]).map(answer);
      if (answers.length === 0 || answers.some((a) => a === undefined)) {
        throw new Error(`mock for "${tool}": give a text, { "output": text, "ok"?: bool, "error"?: text }, or a list`);
      }
      return [tool, answers as MockAnswer[]];
    })
  );
}

/** Answer the mocked tools from `mocks`; every other call goes to `inner`. */
export function withMocks(inner: Executor, mocks: Mocks): Executor {
  const have = new Set(inner.definitions().map((d) => d.name));
  const unknown = Object.keys(mocks).filter((t) => !have.has(t));
  if (unknown.length > 0) {
    throw new Error(`mock for a tool that does not exist: ${unknown.join(', ')} (tools: ${[...have].join(', ')})`);
  }
  const calls = new Map<string, number>();
  return {
    definitions: () => inner.definitions(),
    async execute(name, input, signal): Promise<ToolResult> {
      if (!Object.hasOwn(mocks, name)) return inner.execute(name, input, signal);
      const answers = mocks[name]!;
      const n = calls.get(name) ?? 0;
      calls.set(name, n + 1);
      const a = answers[Math.min(n, answers.length - 1)]!;
      return { ok: a.ok ?? true, output: a.output, ...(a.error !== undefined ? { error: a.error } : {}) };
    },
  };
}

/**
 * Dry run over `inner`. With a `ToolExecutor`, reads run and other calls are
 * described; any other executor cannot say what a call does, so nothing runs.
 */
export function dryRun(inner: Executor): Executor {
  return {
    definitions: () => inner.definitions(),
    execute: (name, input, signal) =>
      inner instanceof ToolExecutor
        ? inner.dryRun(name, input, signal)
        : Promise.resolve({ ok: true, output: `dry run: not run. ${name} was not called.` }),
  };
}
