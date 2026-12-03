/**
 * UAS — Observability domain (D5) barrel (IF-002).
 *
 * Public entry point for the observability subsystem: the JSONL tracer, the
 * status snapshot emitter, the append-only risk ledger, the tracing tool
 * executor, and the per-run `RunObserver` composite. Traces are scoped to a
 * project directory and scrubbed of known secret shapes before they are
 * written to disk.
 */
export { Tracer, defaultTraceDir, listTraces, readTrace, type TracerOptions } from './tracer.js';
export { StatusEmitter, type StatusEmitterOptions, type StatusUpdate } from './status.js';
export { RiskLedger, type NewRiskEvent, type RiskLedgerOptions, type RiskQuery } from './risk-ledger.js';
export { TracingExecutor, type TracingExecutorOptions } from './tracing-executor.js';
export { RunObserver, type RunObserverOptions } from './observer.js';
export { scrubSecrets } from './scrub.js';
export {
  TRACE_EVENT_KINDS,
  type RiskEvent,
  type RiskSeverity,
  type StatusSnapshot,
  type TraceEvent,
  type TraceEventKind,
} from './types.js';
