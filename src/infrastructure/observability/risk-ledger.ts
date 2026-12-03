/**
 * UAS — Risk ledger (IF-002).
 *
 * An append-only ledger of governance/security events: policy denials,
 * approval decisions, secret detections, gate rejections, spending-limit
 * breaches, ... Each event is recorded with timestamp, actor, action, target,
 * outcome, and context — enough for forensic reconstruction.
 *
 * The ledger is **append-only**: there is no delete or modify path. When a
 * `StorageBackend` is supplied the ledger is persisted (survives restarts)
 * under a namespaced key; when a `Tracer` is supplied each event is also
 * mirrored as a `risk` trace event so the trace and the ledger agree.
 */
import type { UasId } from '../../types/index.js';
import type { StorageBackend } from '../../runtime/storage/index.js';
import type { Tracer } from './tracer.js';
import type { RiskEvent, RiskSeverity } from './types.js';

const STORAGE_PREFIX = 'risk/';

export interface RiskLedgerOptions {
  readonly runId: UasId;
  /** Persist the ledger so it survives restarts. */
  readonly storage?: StorageBackend;
  /** Also mirror each event as a `risk` trace event. */
  readonly tracer?: Tracer;
  /** The actor (agent id) recorded on events, when known. */
  readonly actor?: string;
}

/** A new risk event (the ledger assigns `seq`, `ts`, and `runId`). */
export type NewRiskEvent = Omit<RiskEvent, 'seq' | 'ts' | 'runId'>;

/** Filter for `query`. All provided fields must match (AND). */
export interface RiskQuery {
  readonly severity?: RiskSeverity | readonly RiskSeverity[];
  readonly category?: string;
  readonly actor?: string;
  readonly action?: string;
  readonly target?: string;
}

/**
 * Append-only risk/governance ledger (IF-002).
 */
export class RiskLedger {
  private readonly runId: UasId;
  private readonly storage: StorageBackend | undefined;
  private readonly tracer: Tracer | undefined;
  private readonly actor: string | undefined;
  private readonly events: RiskEvent[];
  private seq = 0;

  constructor(options: RiskLedgerOptions) {
    this.runId = options.runId;
    this.storage = options.storage;
    this.tracer = options.tracer;
    this.actor = options.actor;
    this.events = this.load();
    this.seq = this.events.length;
  }

  /** All recorded events, in append order. */
  get all(): readonly RiskEvent[] {
    return this.events;
  }

  /** The number of recorded events. */
  get size(): number {
    return this.events.length;
  }

  /**
   * Append a governance/security event. Assigns `seq`, `ts`, `runId`, persists
   * (when storage is set), and mirrors to the trace (when a tracer is set).
   * Returns the recorded event.
   */
  record(event: NewRiskEvent): RiskEvent {
    const actor = event.actor ?? this.actor;
    const recorded: RiskEvent = {
      seq: ++this.seq,
      ts: new Date().toISOString(),
      runId: this.runId,
      severity: event.severity,
      category: event.category,
      ...(actor !== undefined ? { actor } : {}),
      ...(event.action !== undefined ? { action: event.action } : {}),
      ...(event.target !== undefined ? { target: event.target } : {}),
      ...(event.outcome !== undefined ? { outcome: event.outcome } : {}),
      ...(event.context !== undefined ? { context: event.context } : {}),
    };
    this.events.push(recorded);
    this.persist();
    this.tracer?.record('risk', {
      severity: recorded.severity,
      category: recorded.category,
      ...(recorded.actor !== undefined ? { actor: recorded.actor } : {}),
      ...(recorded.action !== undefined ? { action: recorded.action } : {}),
      ...(recorded.target !== undefined ? { target: recorded.target } : {}),
      ...(recorded.outcome !== undefined ? { outcome: recorded.outcome } : {}),
      ...(recorded.context !== undefined ? { context: recorded.context } : {}),
    });
    return recorded;
  }

  /** Query recorded events by severity / category / actor / action / target. */
  query(filter: RiskQuery = {}): RiskEvent[] {
    return this.events.filter((e) => {
      if (filter.severity !== undefined) {
        const wanted = Array.isArray(filter.severity) ? filter.severity : [filter.severity];
        if (!wanted.includes(e.severity)) return false;
      }
      if (filter.category !== undefined && e.category !== filter.category) return false;
      if (filter.actor !== undefined && e.actor !== filter.actor) return false;
      if (filter.action !== undefined && e.action !== filter.action) return false;
      if (filter.target !== undefined && e.target !== filter.target) return false;
      return true;
    });
  }

  private load(): RiskEvent[] {
    if (this.storage === undefined) return [];
    const stored = this.storage.get<RiskEvent[]>(`${STORAGE_PREFIX}${this.runId}`);
    return stored ?? [];
  }

  private persist(): void {
    if (this.storage === undefined) return;
    this.storage.set(`${STORAGE_PREFIX}${this.runId}`, this.events);
  }
}
