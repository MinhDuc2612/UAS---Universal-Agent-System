/**
 * UAS — Orchestration shared types (M5: RT-006, RT-007, RT-009).
 *
 * The orchestration domain runs a pipeline of stages. A stage is either a
 * fan-out (run N subagents in parallel under a concurrency cap, then barrier —
 * RT-006/RT-009) or a gate (pause for approval, fail closed — RT-007). After
 * every stage a checkpoint is persisted so an interrupted run resumes from its
 * last completed stage (RT-009).
 */
import type { UasId } from '../../types/index.js';
import type { UsageStats } from '../../intelligence/providers/interface.js';

/** The result of a single subagent run (RT-006). */
export interface SubAgentResult {
  readonly ok: boolean;
  /** The subagent's final output text. */
  readonly output: string;
  /** Number of provider iterations (when available). */
  readonly iterations?: number;
  /** Aggregated usage across the subagent's calls (when available). */
  readonly usage?: UsageStats;
  /** Present when the subagent failed. */
  readonly error?: string;
}

/**
 * Runs a single subagent task. Implementations MUST be concurrency-safe:
 * concurrent `run` calls must not share mutable state (each call uses its own
 * context/provider). The M4 `AgentLoop` is adapted to this contract by
 * `agentLoopRunner`. Subagents inherit the caller's permission scope — the
 * runner never grants extra privileges (no escalation).
 */
export interface SubAgentRunner {
  run(task: string): Promise<SubAgentResult>;
}

/** A fan-out stage: run N subagent tasks in parallel (RT-006, RT-009). */
export interface FanOutSpec {
  /** The tasks to run in parallel. */
  readonly tasks: readonly string[];
  /** Max concurrent subagents (RT-009). Defaults to `tasks.length`. */
  readonly maxConcurrency?: number;
  /** Stop launching new work once any subagent fails (default true). */
  readonly failFast?: boolean;
}

/** The result of a fan-out stage (results aligned with `spec.tasks`). */
export interface FanOutResult {
  readonly ok: boolean;
  readonly results: readonly SubAgentResult[];
}

/** A gate decision (RT-007). */
export type GateDecision = 'approve' | 'reject';

/** The proposal a gate presents for approval. */
export interface GateInfo {
  /** The gate's stage name (e.g. `plan`, `review`, `commit`). */
  readonly name: string;
  /** The proposal content to approve. */
  readonly proposal: string;
}

/**
 * Approves or rejects a gate. May be synchronous or async. When it throws or
 * returns an invalid value, the gate fails closed (treated as `reject`).
 */
export type GateApprover = (info: GateInfo) => Promise<GateDecision> | GateDecision;

/** The result of a gate stage (RT-007). */
export interface GateResult {
  readonly ok: boolean;
  readonly decision: GateDecision;
  /** The resolved proposal that was presented. */
  readonly proposal: string;
  /** Present when the approver was absent, threw, or returned an invalid value. */
  readonly error?: string;
}

/** A gate stage: pause the pipeline for approval (RT-007). */
export interface GateSpec {
  /** The gate's stage name. */
  readonly name: string;
  /**
   * The proposal to present. A static string, or a function of the prior
   * stage records (e.g. the Plan output feeding the Review gate).
   */
  readonly proposal: string | ((prior: readonly StageRecord[]) => string);
}

/** A completed stage's record (persisted in checkpoints). */
export interface StageRecord {
  readonly stageId: string;
  readonly kind: 'fanOut' | 'gate';
  readonly result: FanOutResult | GateResult;
}

/** A pipeline stage (RT-006 fan-out or RT-007 gate). */
export type Stage =
  | { readonly kind: 'fanOut'; readonly id: string; readonly spec: FanOutSpec }
  | { readonly kind: 'gate'; readonly id: string; readonly spec: GateSpec };

/** A checkpoint: the resumable state of a run (RT-009). */
export interface Checkpoint {
  readonly runId: UasId;
  /** Index of the next stage to run (stages before this are complete). */
  readonly nextStageIndex: number;
  /** Completed stage records, aligned with stage index 0..nextStageIndex-1. */
  readonly completed: readonly StageRecord[];
  readonly createdAt: number;
  readonly updatedAt: number;
}

/** The final result of an orchestration run. */
export interface OrchestrationResult {
  readonly ok: boolean;
  readonly runId: UasId;
  /** All stage records (restored + newly run), in stage order. */
  readonly stages: readonly StageRecord[];
  /** Present when the run was rejected at a gate (fail closed). */
  rejectedAt?: string;
  /** Present when a fan-out stage failed. */
  failedAt?: string;
}

/** Emitted per stage for observability (the M6 hook point). */
export interface StageEvent {
  readonly stageId: string;
  readonly kind: 'fanOut' | 'gate';
  readonly index: number;
  /** True when the stage was restored from a checkpoint (not re-run). */
  readonly restored: boolean;
  readonly result: FanOutResult | GateResult;
}
