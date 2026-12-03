/**
 * UAS — Orchestrator tests (RT-006, RT-007, RT-009).
 */
import { describe, expect, it } from 'vitest';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { Orchestrator } from '../../../src/runtime/orchestration/orchestrator.js';
import type { GateDecision, Stage, StageEvent } from '../../../src/runtime/orchestration/types.js';
import { mockRunner } from './mock-runner.js';

const stages: Stage[] = [
  { kind: 'fanOut', id: 'plan', spec: { tasks: ['plan-task'] } },
  { kind: 'gate', id: 'review', spec: { name: 'review', proposal: 'approve the plan?' } },
  { kind: 'fanOut', id: 'commit', spec: { tasks: ['commit-task'] } },
];

describe('Orchestrator (RT-006, RT-007, RT-009)', () => {
  it('runs a full pipeline: fan-out → gate → fan-out (all approved)', async () => {
    const runner = mockRunner();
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
    expect(result.stages[0]?.kind).toBe('fanOut');
    expect(result.stages[1]?.kind).toBe('gate');
    expect(result.stages[2]?.kind).toBe('fanOut');
    // The gate was approved.
    const gateRecord = result.stages[1];
    if (gateRecord !== undefined && gateRecord.kind === 'gate' && 'decision' in gateRecord.result) {
      expect(gateRecord.result.decision).toBe('approve');
    }
    // Both fan-out stages ran their tasks.
    expect(runner.launched()).toEqual(['plan-task', 'commit-task']);
    // A completed run deletes its checkpoint.
    expect(storage.keys('orchestration/')).toHaveLength(0);
    storage.close();
  });

  it('stops at a rejected gate (fail closed) and records rejectedAt', async () => {
    const runner = mockRunner();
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
    // Only the plan fan-out ran; commit never launched.
    expect(runner.launched()).toEqual(['plan-task']);
    // A checkpoint was saved (for resume).
    expect(storage.keys('orchestration/')).toHaveLength(1);
    storage.close();
  });

  it('fails closed when there is no approver', async () => {
    const runner = mockRunner();
    const orch = new Orchestrator({ runner, stages });
    const result = await orch.run();
    expect(result.ok).toBe(false);
    expect(result.rejectedAt).toBe('review');
  });

  it('stops at a failed fan-out stage and records failedAt', async () => {
    const runner = mockRunner({ outcomes: { 'plan-task': 'fail' } });
    const storage = createStorage({ backend: 'memory' });
    const orch = new Orchestrator({
      runner,
      stages,
      approver: async (): Promise<GateDecision> => 'approve',
      storage,
    });
    const result = await orch.run();
    expect(result.ok).toBe(false);
    expect(result.failedAt).toBe('plan');
    // The gate after the failed fan-out never ran.
    expect(result.stages).toHaveLength(0); // no stage completed
    storage.close();
  });

  it('emits onStage events in order', async () => {
    const runner = mockRunner();
    const events: StageEvent[] = [];
    const orch = new Orchestrator({
      runner,
      stages,
      approver: async (): Promise<GateDecision> => 'approve',
      onStage: (e) => events.push(e),
    });
    await orch.run();
    expect(events.map((e) => e.stageId)).toEqual(['plan', 'review', 'commit']);
    expect(events.every((e) => e.restored === false)).toBe(true);
  });

  it('resumes an interrupted run from its checkpoint (RT-009)', async () => {
    const runner = mockRunner();
    const storage = createStorage({ backend: 'memory' });
    const runId = 'resume-run';

    // First run: the review gate rejects → the run stops after the plan stage.
    const first = new Orchestrator({
      runner,
      stages,
      approver: async (): Promise<GateDecision> => 'reject',
      storage,
      runId,
    });
    const firstResult = await first.run();
    expect(firstResult.ok).toBe(false);
    expect(firstResult.rejectedAt).toBe('review');
    expect(runner.launched()).toEqual(['plan-task']);

    // Resume: same runId + storage, but the approver now approves. The plan
    // stage is restored from the checkpoint (NOT re-run); only commit runs.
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
    // plan-task was NOT re-launched on resume; only commit-task was added.
    expect(runner.launched()).toEqual(['plan-task', 'commit-task']);
    // The completed run deleted its checkpoint.
    expect(storage.keys('orchestration/')).toHaveLength(0);
    storage.close();
  });

  it('resumes mid-pipeline after a later fan-out failure (RT-009)', async () => {
    const storage = createStorage({ backend: 'memory' });
    const runId = 'resume-run-2';

    // First run: plan + review complete (checkpoint saved), then the commit
    // fan-out fails → the run stops with a checkpoint at nextIndex=2.
    const failingRunner = mockRunner({ outcomes: { 'commit-task': 'fail' } });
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

    // Resume with a fixed runner: plan + review are restored from the
    // checkpoint (NOT re-run); only the commit fan-out re-runs.
    const fixedRunner = mockRunner();
    const second = new Orchestrator({
      runner: fixedRunner,
      stages,
      approver: async (): Promise<GateDecision> => 'approve',
      storage,
      runId,
    });
    const secondResult = await second.run();
    expect(secondResult.ok).toBe(true);
    expect(secondResult.stages).toHaveLength(3);
    // Only the commit task was launched on resume (plan/review restored).
    expect(fixedRunner.launched()).toEqual(['commit-task']);
    expect(storage.keys('orchestration/')).toHaveLength(0);
    storage.close();
  });

  it('runs without storage (no checkpointing) and still completes', async () => {
    const runner = mockRunner();
    const orch = new Orchestrator({ runner, stages, approver: async (): Promise<GateDecision> => 'approve' });
    const result = await orch.run();
    expect(result.ok).toBe(true);
    expect(result.stages).toHaveLength(3);
  });
});
