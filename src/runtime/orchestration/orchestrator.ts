/**
 * UAS — Orchestrator (M5: RT-006, RT-007, RT-009).
 *
 * Runs a pipeline of stages (fan-out and gates) in order:
 *
 *   1. Fan-out stages run N subagents in parallel under a concurrency cap,
 *      then barrier (RT-006, RT-009).
 *   2. Gate stages pause for approval and fail closed (RT-007).
 *   3. After every stage a checkpoint is persisted, so an interrupted run
 *      restores from its last completed stage and resumes (RT-009).
 *
 * Security: subagents inherit the caller's permission scope (the runner is
 * passed through untouched — no privilege escalation). Gates fail closed on
 * invalid input. The orchestrator is local-first: it runs with no network and
 * no external service (the runner and approver are injected).
 */
import { randomUUID } from 'node:crypto';
import type { UasId } from '../../types/index.js';
import type { StorageBackend } from '../storage/index.js';
import type { InferenceEngine } from '../agent-loop.js';
import type { ToolExecutor } from '../tool-executor.js';
import { ContextManager } from '../context-manager.js';
import { AgentLoop } from '../agent-loop.js';
import { fanOut } from './fan-out.js';
import { gate } from './gates.js';
import { CheckpointStore } from './checkpoint.js';
import type {
  Checkpoint,
  GateApprover,
  OrchestrationResult,
  Stage,
  StageEvent,
  StageRecord,
  SubAgentResult,
  SubAgentRunner,
} from './types.js';

export interface OrchestratorOptions {
  /** The subagent runner (RT-006). */
  readonly runner: SubAgentRunner;
  /** The pipeline stages, in order (RT-006/RT-007). */
  readonly stages: readonly Stage[];
  /**
   * The approver for gate stages (RT-007). When omitted, every gate fails
   * closed (rejects).
   */
  readonly approver?: GateApprover;
  /**
   * Storage for checkpoints (RT-009). When omitted, the run is not resumable
   * (no checkpointing) and `runId` is still generated.
   */
  readonly storage?: StorageBackend;
  /**
   * A specific run id to use (for resume). When omitted, a new id is
   * generated. To resume, pass the id of a previously checkpointed run.
   */
  readonly runId?: UasId;
  /** Per-stage observability hook (the M6 hook point). */
  readonly onStage?: (event: StageEvent) => void;
}

/**
 * The orchestration engine (RT-006, RT-007, RT-009).
 */
export class Orchestrator {
  private readonly options: OrchestratorOptions;
  private readonly checkpoints: CheckpointStore | undefined;

  constructor(options: OrchestratorOptions) {
    this.options = options;
    this.checkpoints = options.storage !== undefined ? new CheckpointStore(options.storage) : undefined;
  }

  /**
   * Run the pipeline. Restores from a checkpoint when one exists for the
   * run id (RT-009), then runs the remaining stages, checkpointing after each.
   *
   * - A fan-out stage failure stops the run (returns `ok: false`, `failedAt`).
   * - A rejected gate stops the run (returns `ok: false`, `rejectedAt`).
   * - On success, the checkpoint is deleted (the run is complete).
   */
  async run(): Promise<OrchestrationResult> {
    const { stages, runner, approver } = this.options;
    const runId = this.options.runId ?? randomUUID();

    // Restore from a checkpoint when available (RT-009).
    let completed: StageRecord[] = [];
    let nextIndex = 0;
    if (this.checkpoints !== undefined) {
      const existing = this.checkpoints.load(runId);
      if (existing !== undefined) {
        completed = [...existing.completed];
        nextIndex = existing.nextStageIndex;
      }
    }

    const records: StageRecord[] = [...completed];

    for (let i = nextIndex; i < stages.length; i++) {
      const stage = stages[i];
      if (stage === undefined) break;

      let record: StageRecord;
      if (stage.kind === 'fanOut') {
        const result = await fanOut({
          runner,
          tasks: stage.spec.tasks,
          ...(stage.spec.maxConcurrency !== undefined ? { maxConcurrency: stage.spec.maxConcurrency } : {}),
          ...(stage.spec.failFast !== undefined ? { failFast: stage.spec.failFast } : {}),
        });
        record = { stageId: stage.id, kind: 'fanOut', result };
        this.options.onStage?.({ stageId: stage.id, kind: 'fanOut', index: i, restored: false, result });
        if (!result.ok) {
          return this.finish(runId, records, { ok: false, failedAt: stage.id });
        }
      } else {
        const result = await gate({
          name: stage.spec.name,
          proposal: stage.spec.proposal,
          ...(approver !== undefined ? { approver } : {}),
          prior: records,
        });
        record = { stageId: stage.id, kind: 'gate', result };
        this.options.onStage?.({ stageId: stage.id, kind: 'gate', index: i, restored: false, result });
        if (!result.ok) {
          // A rejected gate fails closed — stop the run.
          return this.finish(runId, records, { ok: false, rejectedAt: stage.id });
        }
      }

      records.push(record);
      this.checkpoint(runId, i + 1, records);
    }

    return this.finish(runId, records, { ok: true });
  }

  private checkpoint(runId: UasId, nextStageIndex: number, completed: readonly StageRecord[]): void {
    if (this.checkpoints === undefined) return;
    const checkpoint: Checkpoint = {
      runId,
      nextStageIndex,
      completed: [...completed],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.checkpoints.save(checkpoint);
  }

  private finish(
    runId: UasId,
    stages: readonly StageRecord[],
    outcome: { ok: boolean; failedAt?: string; rejectedAt?: string }
  ): OrchestrationResult {
    // A completed run no longer needs its checkpoint.
    if (outcome.ok && this.checkpoints !== undefined) this.checkpoints.delete(runId);

    const result: OrchestrationResult = { ok: outcome.ok, runId, stages };
    if (outcome.failedAt !== undefined) result.failedAt = outcome.failedAt;
    if (outcome.rejectedAt !== undefined) result.rejectedAt = outcome.rejectedAt;
    return result;
  }
}

/**
 * Build a `SubAgentRunner` from the M4 agent-loop components (RT-006).
 *
 * Each subagent gets a **fresh** `ContextManager` so concurrent subagents do
 * not share mutable context. The shared `provider`, `executor`, and `model`
 * are reused — the executor enforces permissions/sandbox per call, so
 * subagents inherit the caller's scope (no privilege escalation).
 */
export interface AgentLoopRunnerOptions {
  /** The inference engine (provider or router). */
  readonly provider: InferenceEngine;
  /** The tool executor (RT-002) — shared across subagents. */
  readonly executor: ToolExecutor;
  /** The model id to request. */
  readonly model: UasId;
  /** Context budget per subagent (defaults to the dev profile). */
  readonly maxTokens?: number;
  /** Hard cap on loop iterations per subagent (defaults to the loop's 20). */
  readonly maxIterations?: number;
}

/**
 * Create a concurrency-safe `SubAgentRunner` from agent-loop components.
 */
export function agentLoopRunner(options: AgentLoopRunnerOptions): SubAgentRunner {
  return {
    async run(task: string): Promise<SubAgentResult> {
      const context: ContextManager =
        options.maxTokens !== undefined ? new ContextManager({ maxTokens: options.maxTokens }) : new ContextManager();
      const subLoop = new AgentLoop({
        provider: options.provider,
        executor: options.executor,
        context,
        model: options.model,
        ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
      });
      const result = await subLoop.run(task);
      return {
        ok: result.ok,
        output: result.finalText,
        iterations: result.iterations,
        usage: result.usage,
        ...(result.error !== undefined ? { error: result.error } : {}),
      };
    },
  };
}
