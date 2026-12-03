/**
 * UAS — M5 integration test: multi-agent orchestration (RT-006, RT-007, RT-009).
 *
 * Wires the real M4 `AgentLoop` (via `agentLoopRunner`) into the `Orchestrator`
 * with a real tool executor and a deterministic mock provider (no network, no
 * live keys). Verifies the M5 completion criterion: a multi-agent task with
 * fan-out + gate + resume completes correctly.
 */
import { mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionEngine, type PermissionRule } from '../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../src/security/sandbox.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import { Orchestrator, agentLoopRunner, type Stage } from '../../src/runtime/orchestration/index.js';
import { textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';
import type { GateDecision } from '../../src/runtime/orchestration/types.js';

function permissivePolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'allow-commands', effect: 'allow', kind: 'command' },
  ];
}

describe('M5 orchestration integration (RT-006, RT-007, RT-009)', () => {
  let root: string;
  let executor: ToolExecutor;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-orch-'));
    executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  /**
   * Build a deterministic `InferenceEngine` that, per subagent task, returns a
   * sequence: write a file, then a final text. The provider is shared across
   * subagents; each subagent gets a fresh context (via `agentLoopRunner`).
   */
  function makeProvider(fileForTask: (task: string) => { path: string; content: string; final: string }) {
    return {
      async chat(req: import('../../src/intelligence/providers/interface.js').ChatRequest) {
        // The last user message carries the subagent task.
        const messages = req.messages;
        const lastUser = [...messages].reverse().find((m) => m.role === 'user');
        const task = lastUser?.content.find((b) => b.type === 'text')?.text ?? 'task';
        const { path, content, final } = fileForTask(task);
        // First call for a task → write; second → final text.
        const hasWritten = messages.some((m) =>
          m.content.some((b) => b.type === 'toolResult' && b.content.includes('Wrote'))
        );
        if (!hasWritten) {
          return toolCallResponse('tc', 'write', { path, content });
        }
        return textResponse(final);
      },
    };
  }

  it('fan-out runs parallel subagents that write files; gate approves; commit completes', async () => {
    const provider = makeProvider((task) => ({
      path: `${task}.txt`,
      content: `content of ${task}`,
      final: `done ${task}`,
    }));
    const runner = agentLoopRunner({
      provider,
      executor,
      model: 'mock-model',
      maxTokens: 100_000,
      maxIterations: 5,
    });

    const stages: Stage[] = [
      { kind: 'fanOut', id: 'plan', spec: { tasks: ['alpha', 'beta', 'gamma'], maxConcurrency: 2 } },
      { kind: 'gate', id: 'review', spec: { name: 'review', proposal: 'approve the plan?' } },
      { kind: 'fanOut', id: 'commit', spec: { tasks: ['delta'] } },
    ];

    const storage = createStorage({ backend: 'memory' });
    const orch = new Orchestrator({
      runner,
      stages,
      approver: async (): Promise<GateDecision> => 'approve',
      storage,
    });
    const result = await orch.run();

    expect(result.ok).toBe(true);
    expect(result.stages).toHaveLength(3);
    // All four subagent files were written to the real project root.
    for (const name of ['alpha', 'beta', 'gamma', 'delta']) {
      const body = await readFile(join(root, `${name}.txt`), 'utf8');
      expect(body).toBe(`content of ${name}`);
    }
    // The gate was approved.
    const gateRecord = result.stages[1];
    expect(gateRecord?.kind).toBe('gate');
    if (gateRecord?.kind === 'gate' && 'decision' in gateRecord.result) {
      expect(gateRecord.result.decision).toBe('approve');
    }
    storage.close();
  });

  it('a rejected gate stops the run before the commit fan-out (fail closed)', async () => {
    const provider = makeProvider((task) => ({
      path: `${task}.txt`,
      content: `content of ${task}`,
      final: `done ${task}`,
    }));
    const runner = agentLoopRunner({
      provider,
      executor,
      model: 'mock-model',
      maxTokens: 100_000,
      maxIterations: 5,
    });
    const stages: Stage[] = [
      { kind: 'fanOut', id: 'plan', spec: { tasks: ['alpha'] } },
      { kind: 'gate', id: 'review', spec: { name: 'review', proposal: 'approve?' } },
      { kind: 'fanOut', id: 'commit', spec: { tasks: ['delta'] } },
    ];
    const storage = createStorage({ backend: 'memory' });
    const orch = new Orchestrator({
      runner,
      stages,
      approver: async (): Promise<GateDecision> => 'reject',
      storage,
    });
    const result = await orch.run();
    expect(result.ok).toBe(false);
    expect(result.rejectedAt).toBe('review');
    // The plan file was written; the commit file was NOT.
    await expect(readFile(join(root, 'alpha.txt'), 'utf8')).resolves.toBe('content of alpha');
    await expect(readFile(join(root, 'delta.txt'), 'utf8')).rejects.toThrow();
    storage.close();
  });

  it('resumes an interrupted run: plan restored from checkpoint, only commit re-runs', async () => {
    const provider = makeProvider((task) => ({
      path: `${task}.txt`,
      content: `content of ${task}`,
      final: `done ${task}`,
    }));
    const runner = agentLoopRunner({
      provider,
      executor,
      model: 'mock-model',
      maxTokens: 100_000,
      maxIterations: 5,
    });
    const stages: Stage[] = [
      { kind: 'fanOut', id: 'plan', spec: { tasks: ['alpha'] } },
      { kind: 'gate', id: 'review', spec: { name: 'review', proposal: 'approve?' } },
      { kind: 'fanOut', id: 'commit', spec: { tasks: ['delta'] } },
    ];
    const storage = createStorage({ backend: 'memory' });
    const runId = 'integration-run';

    // First run: the commit fan-out fails (delta's write is denied) → the run
    // stops with a checkpoint after plan + review.
    const denyingExecutor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([
        { name: 'allow-file-writes', effect: 'allow', kind: 'file', actions: ['write'] },
        // A specific deny is always final: the commit subagent's write of
        // delta.txt is denied, while the plan subagent's alpha.txt write is
        // allowed. This makes the run fail at the commit stage (not plan).
        { name: 'deny-commit-write', effect: 'deny', kind: 'file', actions: ['write'], match: 'delta.txt' },
      ]),
    });
    const failingRunner = agentLoopRunner({
      provider,
      executor: denyingExecutor,
      model: 'mock-model',
      maxTokens: 100_000,
      maxIterations: 5,
    });
    const first = new Orchestrator({
      runner: failingRunner,
      stages,
      approver: async (): Promise<GateDecision> => 'approve',
      storage,
      runId,
    });
    const firstResult = await first.run();
    expect(firstResult.ok).toBe(false);
    expect(firstResult.failedAt).toBe('commit');
    // A checkpoint was saved (plan + review completed).
    expect(storage.keys('orchestration/')).toHaveLength(1);

    // Resume with the permissive runner: plan + review are restored (NOT
    // re-run); only the commit fan-out re-runs and writes delta.txt.
    const second = new Orchestrator({
      runner,
      stages,
      approver: async (): Promise<GateDecision> => 'approve',
      storage,
      runId,
    });
    const secondResult = await second.run();
    expect(secondResult.ok).toBe(true);
    expect(secondResult.stages).toHaveLength(3);
    // delta.txt is now written by the resumed commit fan-out.
    await expect(readFile(join(root, 'delta.txt'), 'utf8')).resolves.toBe('content of delta');
    // The completed run deleted its checkpoint.
    expect(storage.keys('orchestration/')).toHaveLength(0);
    storage.close();
  });
});
