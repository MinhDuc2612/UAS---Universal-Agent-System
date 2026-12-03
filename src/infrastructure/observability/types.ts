/**
 * UAS — Observability shared types (IF-002).
 *
 * Three artifacts make every agent action traceable:
 *
 * - **TraceEvent** — one line of the JSONL trace (a decision, tool call,
 *   handoff, status, risk event, ...). The trace is the append-only record of
 *   a run, scoped to a project directory.
 * - **StatusSnapshot** — a point-in-time view of a run's progress, emitted as
 *   it happens and kept in memory for live queries.
 * - **RiskEvent** — a governance/security event (policy denial, approval,
 *   secret detection, gate rejection, ...) recorded in the append-only risk
 *   ledger.
 *
 * All payloads are scrubbed of known secret shapes before they are persisted
 * (see `scrub.ts`), so a trace is safe to keep on disk.
 */
import type { UasId } from '../../types/index.js';

/** The kinds of events a trace can record. */
export const TRACE_EVENT_KINDS = Object.freeze([
  'run.start',
  'run.end',
  'iteration',
  'tool.call',
  'tool.result',
  'decision',
  'handoff',
  'gate',
  'stage',
  'status',
  'risk',
  'error',
] as const);

export type TraceEventKind = (typeof TRACE_EVENT_KINDS)[number];

/** A single line of the JSONL trace. `data` is always secret-scrubbed. */
export interface TraceEvent {
  /** Monotonic sequence number within the run (starts at 1). */
  readonly seq: number;
  /** ISO-8601 timestamp. */
  readonly ts: string;
  /** The run this event belongs to. */
  readonly runId: UasId;
  readonly kind: TraceEventKind;
  /** The actor (agent id) that produced the event, when known. */
  readonly actor?: string;
  /** Structured, secret-scrubbed payload. */
  readonly data: Record<string, unknown>;
}

/** Severity of a risk/governance event. */
export type RiskSeverity = 'info' | 'warn' | 'error' | 'critical';

/** A governance/security event in the append-only risk ledger. */
export interface RiskEvent {
  /** Monotonic sequence number within the run's ledger. */
  readonly seq: number;
  /** ISO-8601 timestamp. */
  readonly ts: string;
  readonly runId: UasId;
  readonly severity: RiskSeverity;
  /** e.g. `policy.deny`, `approval.required`, `secret.detected`, `gate.reject`. */
  readonly category: string;
  readonly actor?: string;
  readonly action?: string;
  readonly target?: string;
  readonly outcome?: string;
  /** Additional scrubbed context for forensic reconstruction. */
  readonly context?: Record<string, unknown>;
}

/** A point-in-time snapshot of a run's progress. */
export interface StatusSnapshot {
  /** ISO-8601 timestamp. */
  readonly ts: string;
  readonly runId: UasId;
  /** High-level state (e.g. `running`, `completed`, `failed`). */
  readonly state: string;
  readonly iterations?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  /** The tool currently executing, when known. */
  readonly activeTool?: string;
  readonly note?: string;
}
