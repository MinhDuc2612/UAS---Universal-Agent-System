/**
 * RT-013: simulation. A dry run runs the real loop and model but changes
 * nothing; mock tools swap a tool's result for a canned one; a run's trace
 * replays the same way every time.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import { listTraces, readTrace } from '../../src/infrastructure/observability/index.js';
import type { ChatResponse } from '../../src/intelligence/providers/interface.js';
import type { InferenceEngine } from '../../src/runtime/agent-loop.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { reconstruct, replay } from '../../src/runtime/orchestration/replay.js';
import { parseMocks } from '../../src/runtime/simulation.js';
import { createStorage } from '../../src/runtime/storage/index.js';

type Call = { readonly name: string; readonly input: Record<string, unknown> };

/** A model that asks for the given tool calls, one turn each, then says "done". */
function scripted(...turns: Call[][]): InferenceEngine {
  let n = 0;
  return {
    async chat(): Promise<ChatResponse> {
      const tools = turns[n++] ?? [];
      return {
        model: 'mock',
        content:
          tools.length > 0
            ? tools.map((t, i) => ({ type: 'toolCall' as const, id: `c${n}-${i}`, ...t }))
            : [{ type: 'text' as const, text: 'done' }],
        stopReason: tools.length > 0 ? 'toolCall' : 'end',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
  };
}

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
});

function project(policy?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'uas-sim-'));
  roots.push(root);
  writeFileSync(join(root, 'in.txt'), 'hello');
  if (policy !== undefined) {
    mkdirSync(join(root, '.uas'));
    writeFileSync(join(root, '.uas', 'policy.json'), JSON.stringify(policy));
  }
  return root;
}

function runtimeAt(root: string, provider: InferenceEngine): UasRuntime {
  const runtime = createRuntime({
    provider,
    cwd: root,
    config: { ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'no-global') }), homeDir: join(root, 'home') },
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
  });
  runtimes.push(runtime);
  return runtime;
}

/** The tool calls of the only run in `root`, from its trace. */
function traced(root: string) {
  const dir = join(root, '.uas', 'traces');
  const [name] = listTraces(dir);
  return reconstruct(readTrace(join(dir, `${name}.jsonl`)));
}

const WRITE = { name: 'write', input: { path: 'out.txt', content: 'x' } };
const BASH = { name: 'bash', input: { command: 'touch made.txt' } };
const READ = { name: 'read', input: { path: 'in.txt' } };

describe('RT-013: dry run', () => {
  it('reads for real, but writes no file, runs no command and fires no hook', async () => {
    const root = project();
    const runtime = runtimeAt(root, scripted([READ, WRITE, BASH]));
    let hooked = 0;
    runtime.hooks.register('PostToolUse', () => void hooked++);
    runtime.hooks.register('Stop', () => void hooked++);

    const result = await runtime.runTask({ task: 'change things', dryRun: true });

    expect(result.ok).toBe(true);
    expect(existsSync(join(root, 'out.txt'))).toBe(false);
    expect(existsSync(join(root, 'made.txt'))).toBe(false);
    expect(hooked).toBe(0);
    const rec = traced(root);
    expect(rec.task).toMatch(/^\[dry run\] change things/);
    const [read, write, bash] = rec.steps[0]!.toolCalls;
    expect(read).toMatchObject({ ok: true, output: expect.stringContaining('hello') });
    expect(write).toMatchObject({ ok: true, output: expect.stringMatching(/^dry run: not run.*write file out\.txt/) });
    expect(bash).toMatchObject({ ok: true, output: expect.stringMatching(/^dry run: not run.*touch made\.txt/) });
  });

  it('still reports what the policy would deny', async () => {
    const root = project({ permissions: [{ name: 'no-out', effect: 'deny', kind: 'file', match: 'out.txt' }] });
    const runtime = runtimeAt(root, scripted([WRITE]));
    await runtime.runTask({ task: 'write', dryRun: true });
    expect(traced(root).steps[0]!.toolCalls[0]).toMatchObject({
      ok: false,
      error: expect.stringMatching(/Denied by policy/),
    });
  });
});

describe('RT-013: mock tools', () => {
  it('a mock replaces a tool; answers go in order and the last one repeats; other tools are real', async () => {
    const root = project();
    const runtime = runtimeAt(root, scripted([BASH], [BASH], [BASH, READ]));
    await runtime.runTask({ task: 'test', mocks: { bash: [{ output: '3 failed' }, { output: 'all passed' }] } });
    const calls = traced(root).steps.flatMap((s) => s.toolCalls);
    expect(calls.map((c) => c.output)).toEqual([
      '3 failed',
      'all passed',
      'all passed',
      expect.stringContaining('hello'),
    ]);
    expect(existsSync(join(root, 'made.txt'))).toBe(false);
  });

  it('a mock works in a dry run too, and a mock for a tool that does not exist is refused', async () => {
    const root = project();
    const runtime = runtimeAt(root, scripted([BASH, WRITE]));
    await runtime.runTask({ task: 't', dryRun: true, mocks: { bash: [{ output: 'ok', ok: true }] } });
    const [bash, write] = traced(root).steps[0]!.toolCalls;
    expect(bash!.output).toBe('ok');
    expect(write!.output).toMatch(/^dry run/);
    await expect(runtime.runTask({ task: 't', mocks: { deploy: [{ output: 'x' }] } })).rejects.toThrow(/deploy/);
  });

  it('parseMocks takes a string or a list, and refuses a bad file', () => {
    expect(parseMocks({ bash: 'ok', grep: [{ output: 'a' }, { output: '', ok: false, error: 'boom' }] })).toEqual({
      bash: [{ ok: true, output: 'ok' }],
      grep: [
        { ok: true, output: 'a' },
        { ok: false, output: '', error: 'boom' },
      ],
    });
    expect(() => parseMocks([])).toThrow(/object/);
    expect(() => parseMocks({ bash: 3 })).toThrow(/bash/);
    expect(() => parseMocks({ bash: [] })).toThrow(/bash/);
    expect(() => parseMocks({ bash: [{ ok: true }] })).toThrow(/bash/);
  });
});

describe('RT-013: replay is deterministic', () => {
  it('a dry run replays to the same result every time, with no divergence', async () => {
    const root = project();
    await runtimeAt(root, scripted([READ, WRITE], [BASH])).runTask({ task: 'sim', dryRun: true });
    const rec = traced(root);
    const a = await replay(rec);
    const b = await replay(rec);
    expect(a).toEqual(b);
    expect(a.divergences).toEqual([]);
    expect(a.finalText).toBe('done');
  });
});

describe('RT-013: uas run --dry-run --mock', () => {
  function ctxFor(runtime: UasRuntime, root: string, out: string[], err: string[]): CliContext {
    return { cwd: root, config: loadConfig({ cwd: root }), out: (l) => out.push(l), err: (l) => err.push(l), runtime };
  }

  it('runs dry with mocks from a file, and says it was a dry run', async () => {
    const root = project();
    writeFileSync(join(root, 'mocks.json'), JSON.stringify({ bash: 'mocked' }));
    const runtime = runtimeAt(root, scripted([BASH, WRITE]));
    const out: string[] = [];
    const code = await createCli().execute(
      'run',
      ['do', '--dry-run', '--mock', 'mocks.json'],
      ctxFor(runtime, root, out, [])
    );
    expect(code).toBe(0);
    expect(out.join('\n')).toMatch(/dry run: nothing was changed/);
    expect(existsSync(join(root, 'out.txt'))).toBe(false);
    expect(traced(root).steps[0]!.toolCalls[0]!.output).toBe('mocked');
  });

  it('a mock file that is missing or wrong is a usage error', async () => {
    const root = project();
    writeFileSync(join(root, 'bad.json'), JSON.stringify({ bash: 3 }));
    const runtime = runtimeAt(root, scripted());
    for (const file of ['nope.json', 'bad.json']) {
      const err: string[] = [];
      const code = await createCli().execute('run', ['do', '--mock', file], ctxFor(runtime, root, [], err));
      expect(code).toBe(2);
      expect(err.join('\n')).toMatch(/--mock/);
    }
  });
});
