/**
 * UAS — Orchestration domain (M5: RT-006, RT-007, RT-009).
 *
 * Multi-agent orchestration: fan-out + barriers (RT-006), gated loops
 * (Plan → Review → Commit, RT-007), and concurrency capping + checkpoint/
 * restore resumability (RT-009). Built on the M4 agent loop, tool executor,
 * context manager, and storage.
 */
export { Barrier, fanOut, type FanOutOptions } from './fan-out.js';
export { gate, type GateOptions } from './gates.js';
export { CheckpointStore } from './checkpoint.js';
export {
  Orchestrator,
  agentLoopRunner,
  type AgentLoopRunnerOptions,
  type OrchestratorOptions,
} from './orchestrator.js';
export type {
  Checkpoint,
  FanOutResult,
  FanOutSpec,
  GateApprover,
  GateDecision,
  GateInfo,
  GateResult,
  GateSpec,
  OrchestrationResult,
  Stage,
  StageEvent,
  StageRecord,
  SubAgentResult,
  SubAgentRunner,
} from './types.js';
export { reconstruct, replay, type Reconstruction, type ReplayResult, type ReplayStep } from './replay.js';
export {
  adversarialVerify,
  dedupe,
  parseFindings,
  reviewPipeline,
  DEFAULT_DIMENSIONS,
  type CodeReviewResult,
  type Finding,
  type VerifiedFinding,
} from './code-review.js';
export { tddLoop, type TddPhase, type TddResult, type TestRun } from './tdd.js';
export {
  Mailbox,
  acceptHandoff,
  checkContract,
  createHandoff,
  delegate,
  handOff,
  CoordinationError,
  type AgentMessage,
  type DelegationContract,
  type Handoff,
} from './coordination.js';
