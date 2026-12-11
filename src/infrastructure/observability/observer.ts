/**
 * UAS — Run observer (IF-002).
 *
 * The composite that ties the three observability artifacts together for a
 * single run: a `Tracer` (JSONL), a `StatusEmitter` (snapshots), and a
 * `RiskLedger` (governance events). It is the single object the runtime wires
 * in to make a run traceable:
 *
 * - `start` / `end` bracket the run.
 * - `iteration` records each agent-loop iteration (decision + usage).
 * - `handoff` records a subagent handoff (orchestration).
 * - `gate` records a gate decision (approval / rejection).
 * - `risk` records a governance/security event.
 *
 * The observer is local-first: it writes to a project-scoped trace file and an
 * optional in-memory/SQLite ledger, with no network and no external service.
 */
import { randomUUID } from 'node:crypto';
import type { UasId } from '../../types/index.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import { AuditLog, defaultAuditDir, type AuditActionType } from '../../security/audit-log.js';
import { Tracer, defaultTraceDir } from './tracer.js';
import { StatusEmitter } from './status.js';
import { RiskLedger, type NewRiskEvent } from './risk-ledger.js';
import type { StatusSnapshot, TraceEvent } from './types.js';

export interface RunObserverOptions {
  /** The run id. Generated when omitted. */
  readonly runId?: UasId;
  /** The project-scoped trace directory. Defaults to `<cwd>/.uas/traces`. */
  readonly traceDir?: string;
  /** The actor (agent id) recorded on events, when known. */
  readonly actor?: string;
  /** Persist the risk ledger (survives restarts). */
  readonly storage?: StorageBackend;
  /** The project-scoped audit directory (SG-012). Defaults to `<cwd>/.uas/audit`. */
  readonly auditDir?: string;
  /** An open audit log to share (wins over `auditDir`). */
  readonly audit?: AuditLog;
}

/**
 * The per-run observability composite (IF-002).
 */
export class RunObserver {
  readonly runId: UasId;
  readonly tracer: Tracer;
  readonly status: StatusEmitter;
  readonly risk: RiskLedger;
  /** The append-only audit log of every agent action (SG-012). */
  readonly audit: AuditLog;

  constructor(options: RunObserverOptions = {}) {
    this.runId = options.runId ?? randomUUID();
    const dir = options.traceDir ?? defaultTraceDir();
    this.tracer = new Tracer({
      runId: this.runId,
      dir,
      ...(options.actor !== undefined ? { actor: options.actor } : {}),
    });
    this.risk = new RiskLedger({
      runId: this.runId,
      tracer: this.tracer,
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.actor !== undefined ? { actor: options.actor } : {}),
    });
    this.status = new StatusEmitter({
      runId: this.runId,
      tracer: this.tracer,
    });
    this.audit =
      options.audit ??
      new AuditLog({
        dir: options.auditDir ?? defaultAuditDir(),
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
      });
  }

  /** The path of the trace file on disk. */
  get tracePath(): string {
    return this.tracer.path;
  }

  /** Record a raw trace event. */
  record(kind: TraceEvent['kind'], data: Record<string, unknown> = {}): TraceEvent {
    return this.tracer.record(kind, data);
  }

  /** Mark the run as started. */
  start(note?: string): StatusSnapshot {
    this.tracer.record('run.start', note !== undefined ? { note } : {});
    return this.status.emit({ state: 'running', ...(note !== undefined ? { note } : {}) });
  }

  /** Mark the run as finished (`completed` / `failed`). `run.end` is the terminal trace event. */
  end(ok: boolean, note?: string): StatusSnapshot {
    const snapshot = this.status.emit({ state: ok ? 'completed' : 'failed', ...(note !== undefined ? { note } : {}) });
    this.tracer.record('run.end', { ok, ...(note !== undefined ? { note } : {}) });
    return snapshot;
  }

  /** Record an agent-loop iteration (a decision + its usage). */
  iteration(info: {
    readonly iteration: number;
    readonly toolCalls: readonly string[];
    readonly inputTokens: number;
    readonly outputTokens: number;
    /** The model text of this turn (RT-014 replay). */
    readonly text?: string;
  }): void {
    this.tracer.record('iteration', {
      iteration: info.iteration,
      toolCalls: [...info.toolCalls],
      inputTokens: info.inputTokens,
      outputTokens: info.outputTokens,
      ...(info.text !== undefined ? { text: info.text.slice(0, 4000) } : {}),
    });
  }

  /** Record a subagent handoff (orchestration). */
  handoff(info: { readonly from?: string; readonly to: string; readonly task?: string }): void {
    this.tracer.record('handoff', {
      ...(info.from !== undefined ? { from: info.from } : {}),
      to: info.to,
      ...(info.task !== undefined ? { task: info.task } : {}),
    });
  }

  /** Record a gate decision (approval / rejection). */
  gate(info: { readonly name: string; readonly decision: 'approve' | 'reject'; readonly error?: string }): void {
    this.tracer.record('gate', {
      name: info.name,
      decision: info.decision,
      ...(info.error !== undefined ? { error: info.error } : {}),
    });
    if (info.decision === 'reject') {
      this.risk.record({
        severity: 'warn',
        category: 'gate.reject',
        action: info.name,
        outcome: 'rejected',
        ...(info.error !== undefined ? { context: { reason: info.error } } : {}),
      });
    }
  }

  /** Record a governance/security event in the risk ledger. */
  riskEvent(event: NewRiskEvent): void {
    this.risk.record(event);
  }

  /** Record an agent action in the append-only audit log (SG-012). */
  auditAction(
    action: AuditActionType,
    info: {
      readonly actor?: string;
      readonly target?: string;
      readonly outcome?: string;
      readonly context?: Record<string, unknown>;
    } = {}
  ): void {
    this.audit.recordAction(action, info);
  }
}
