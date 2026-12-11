/**
 * UAS — TDD workflow (SE-009): test → implement → verify.
 *
 *   red:    the agent writes tests only; the test command must FAIL (a test
 *           that passes before the code exists proves nothing).
 *   green:  the agent implements; the test command must pass. Failing output
 *           is fed back, up to `maxFixRounds` attempts.
 *   verify: the test command runs once more, unchanged (catches flaky tests).
 */
import type { SubAgentRunner } from './types.js';

export interface TestRun {
  readonly ok: boolean;
  readonly output: string;
}

export interface TddPhase {
  readonly phase: 'red' | 'green' | 'verify';
  readonly attempt: number;
  readonly testsPassed: boolean;
  readonly agentOk: boolean;
}

export interface TddResult {
  readonly ok: boolean;
  readonly phases: readonly TddPhase[];
  readonly error?: string;
}

export interface TddOptions {
  readonly feature: string;
  readonly runner: SubAgentRunner;
  readonly runTests: () => Promise<TestRun>;
  readonly maxFixRounds?: number;
  readonly onPhase?: (p: TddPhase) => void;
}

const tail = (s: string): string => s.slice(-4000);

export async function tddLoop(o: TddOptions): Promise<TddResult> {
  const phases: TddPhase[] = [];
  const note = (p: TddPhase): void => {
    phases.push(p);
    o.onPhase?.(p);
  };

  const red = await o.runner.run(
    `TDD step 1 (red). Write failing tests ONLY for this feature. Do not write the implementation.\n\nFeature: ${o.feature}`
  );
  const redTests = await o.runTests();
  note({ phase: 'red', attempt: 1, testsPassed: redTests.ok, agentOk: red.ok });
  if (!red.ok) return { ok: false, phases, error: `red: agent failed: ${red.error ?? red.output}` };
  if (redTests.ok) return { ok: false, phases, error: 'red: the new tests already pass, so they test nothing new' };

  let last = redTests;
  const rounds = o.maxFixRounds ?? 3;
  for (let attempt = 1; attempt <= rounds; attempt++) {
    const impl = await o.runner.run(
      `TDD step 2 (green), attempt ${attempt}/${rounds}. Implement the feature so the tests pass. ` +
        `Do not change or delete the tests.\n\nFeature: ${o.feature}\n\nTest output:\n${tail(last.output)}`
    );
    last = await o.runTests();
    note({ phase: 'green', attempt, testsPassed: last.ok, agentOk: impl.ok });
    if (last.ok) {
      const again = await o.runTests();
      note({ phase: 'verify', attempt: 1, testsPassed: again.ok, agentOk: true });
      return again.ok ? { ok: true, phases } : { ok: false, phases, error: 'verify: tests failed on re-run (flaky)' };
    }
  }
  return { ok: false, phases, error: `green: tests still fail after ${rounds} attempts` };
}
