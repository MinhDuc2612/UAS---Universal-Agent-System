/**
 * UAS — CLI integration (CC-001).
 *
 * Drives the `uas` CLI commands through `createCli().execute(...)` with an
 * injected runtime (mock provider) and captured stdout/stderr, proving the
 * headless surface end to end:
 *
 * - `run` — headless task, exit 0, prints finalText
 * - `chat` — one turn, exit 0, prints the reply
 * - `memory` — add / list / search / show
 * - `status` — prints cwd, providers, session/task counts
 * - `statusline` — one line: sessions, running tasks, open work items
 * - `doctor` — exit 0 when checks pass, prints ✓ lines
 *
 * NO network, NO live keys — the inference engine is a mock. `doctor` runs
 * against a temp project config so it never touches `~/.uas`.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, type UasRuntime } from '../../../src/runtime/factory.js';
import { WorkItems } from '../../../src/runtime/work-items.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { createCli, type CliContext } from '../../../src/control/cli/index.js';
import { mockProvider, textResponse } from '../../unit/runtime/mock-provider.js';

interface Captured {
  out: string[];
  err: string[];
}

function ctxFor(runtime: UasRuntime, root: string, captured: Captured): CliContext {
  return {
    cwd: root,
    config: loadConfig({ cwd: root }),
    out: (line) => captured.out.push(line),
    err: (line) => captured.err.push(line),
    runtime,
  };
}

describe('CC-001 integration: uas CLI commands', () => {
  let root: string;
  let runtime: UasRuntime;
  let captured: Captured;
  let cli: ReturnType<typeof createCli>;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-cli-int-'));
    // A fresh mock provider per test (queued responses are consumed FIFO).
    runtime = createRuntime({
      provider: mockProvider({ responses: [textResponse('cli-done')] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
    captured = { out: [], err: [] };
    cli = createCli();
  });
  afterEach(async () => {
    runtime.close();
    await rm(root, { recursive: true, force: true });
  });

  it('run: executes a task headless, exit 0, prints finalText', async () => {
    const code = await cli.execute('run', ['do the thing'], ctxFor(runtime, root, captured));
    expect(code).toBe(0);
    expect(captured.out.join('\n')).toContain('cli-done');
    expect(captured.out.join('\n')).toContain('completed');
  });

  it('run: missing task → usage error, exit 2', async () => {
    const code = await cli.execute('run', [], ctxFor(runtime, root, captured));
    expect(code).toBe(2);
    expect(captured.err.join('\n')).toContain('Usage');
  });

  it('chat: one turn, exit 0, prints the reply', async () => {
    const code = await cli.execute('chat', ['hello there'], ctxFor(runtime, root, captured));
    expect(code).toBe(0);
    expect(captured.out.join('\n')).toContain('cli-done');
  });

  it('memory: add → list → search → show', async () => {
    const add = await cli.execute(
      'memory',
      ['add', 'Deploy notes', 'use blue-green deploys'],
      ctxFor(runtime, root, captured)
    );
    expect(add).toBe(0);
    const savedLine = captured.out.find((l) => l.startsWith('Saved memory'));
    expect(savedLine).toBeDefined();
    const id = savedLine?.replace('Saved memory ', '');

    captured.out = [];
    const list = await cli.execute('memory', ['list'], ctxFor(runtime, root, captured));
    expect(list).toBe(0);
    expect(captured.out).toContain(id);

    captured.out = [];
    const search = await cli.execute('memory', ['search', 'deploy'], ctxFor(runtime, root, captured));
    expect(search).toBe(0);
    expect(captured.out.join('\n')).toContain('Deploy notes');

    captured.out = [];
    const show = await cli.execute('memory', ['show', id ?? ''], ctxFor(runtime, root, captured));
    expect(show).toBe(0);
    expect(captured.out.join('\n')).toContain('use blue-green deploys');
  });

  it('serve: refuses a bad --port before starting anything', async () => {
    for (const port of ['abc', '70000', '1.5', '']) {
      captured.err = [];
      const code = await cli.execute('serve', ['--port', port], ctxFor(runtime, root, captured));
      expect(code).toBe(2);
      expect(captured.err.join('\n')).toContain('Invalid --port');
    }
  });

  it('status: prints cwd, providers, and counts, exit 0', async () => {
    const code = await cli.execute('status', [], ctxFor(runtime, root, captured));
    expect(code).toBe(0);
    const text = captured.out.join('\n');
    expect(text).toContain(`cwd:        ${root}`);
    expect(text).toContain('providers:');
    expect(text).toContain('sessions:');
    expect(text).toContain('tasks:');
  });

  it('statusline: one line with session, running-task, and work-item counts, exit 0', async () => {
    // Seed one session, one running task, one open work item.
    runtime.sessions.createSession();
    const now = Date.now();
    runtime.tasks.createTask({
      id: 'task-running',
      title: 'running',
      state: 'executing',
      createdAt: now,
      updatedAt: now,
      history: [{ from: 'created', to: 'executing', at: now }],
    });
    // Verifying is still running; completed is not.
    for (const state of ['verifying', 'completed'] as const)
      runtime.tasks.createTask({
        id: `task-${state}`,
        title: state,
        state,
        createdAt: now,
        updatedAt: now,
        history: [],
      });
    new WorkItems(runtime.storage).upsert({ title: 'open item' });

    const code = await cli.execute('statusline', [], ctxFor(runtime, root, captured));
    expect(code).toBe(0);
    expect(captured.out).toHaveLength(1);
    expect(captured.out[0]).toBe('UAS \u00b7 1 session \u00b7 2 running \u00b7 1 work item');
  });

  it('doctor: all checks pass, exit 0, prints ✓ lines (temp config, no ~/.uas)', async () => {
    // Temp home + storage through the env layer (a project config file may not
    // set these), so doctor never touches ~/.uas.
    const config = loadConfig({
      cwd: root,
      env: { UAS_HOME_DIR: join(root, 'home'), UAS_STORAGE_PATH: join(root, 'home', 'uas-doctor.sqlite') },
    });
    const code = await cli.execute('doctor', [], {
      ...ctxFor(runtime, root, captured),
      config: { ...config, providers: { ollama: { enabled: true } } },
    });
    expect(code).toBe(0);
    const text = captured.out.join('\n');
    for (const name of ['node version', 'config', 'storage', 'providers', 'sandbox', 'memory vault']) {
      expect(text).toContain(`✓ ${name}`);
    }
    expect(text).toContain('All checks passed.');
  });

  it('unknown command → exit 2', async () => {
    const code = await cli.execute('bogus', [], ctxFor(runtime, root, captured));
    expect(code).toBe(2);
    expect(captured.err.join('\n')).toContain('Unknown command');
  });
});
