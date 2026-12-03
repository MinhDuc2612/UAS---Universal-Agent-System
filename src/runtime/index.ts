/**
 * UAS — Runtime & Orchestration domain (D1) barrel.
 *
 * Public entry point for the agent runtime (M4): the agent loop (RT-001),
 * tool executor (RT-002), context manager (RT-003), state/session store
 * (RT-005), and task lifecycle (RT-012).
 */
export {
  AgentLoop,
  type AgentLoopOptions,
  type AgentResult,
  type InferenceEngine,
  type IterationInfo,
} from './agent-loop.js';
export {
  BUILTIN_TOOLS,
  ToolExecutor,
  type Approver,
  type Executor,
  type Tool,
  type ToolContext,
  type ToolExecutorOptions,
  type ToolResult,
} from './tool-executor.js';
export {
  CONTEXT_PROFILES,
  ContextManager,
  blockTokens,
  defaultSummarizer,
  estimateTokens,
  messageTokens,
  type ContextManagerOptions,
  type ContextProfile,
  type Summarizer,
} from './context-manager.js';
export {
  SessionStore,
  TaskStore,
  type CreateSessionOptions,
  type Session,
  type SessionProvenance,
  type Task,
  type TaskState,
  type TaskTransition,
} from './state.js';
export {
  TERMINAL_STATES,
  TaskLifecycle,
  TaskTransitionError,
  canTransition,
  isTerminal,
  type CreateTaskOptions,
} from './task-lifecycle.js';
