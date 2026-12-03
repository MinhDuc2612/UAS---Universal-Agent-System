/**
 * UAS — Status snapshot emitter (IF-002).
 *
 * Emits point-in-time `StatusSnapshot`s of a run's progress. Each snapshot is
 * recorded as a `status` trace event (so the trace is the durable record) and
 * kept in memory as the latest value for live queries (the dashboard's real-time
 * monitoring reads this).
 */
import type { UasId } from '../../types/index.js';
import type { Tracer } from './tracer.js';
import type { StatusSnapshot } from './types.js';

export interface StatusEmitterOptions {
  readonly runId: UasId;
  readonly tracer: Tracer;
}

export interface StatusUpdate {
  readonly state: string;
  readonly iterations?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly activeTool?: string;
  readonly note?: string;
}

/**
 * Emits and tracks status snapshots for a run (IF-002).
 */
export class StatusEmitter {
  private readonly runId: UasId;
  private readonly tracer: Tracer;
  private latest: StatusSnapshot | undefined;
  private count = 0;

  constructor(options: StatusEmitterOptions) {
    this.runId = options.runId;
    this.tracer = options.tracer;
  }

  /** The most recent snapshot, if any has been emitted. */
  get last(): StatusSnapshot | undefined {
    return this.latest;
  }

  /** The number of snapshots emitted so far. */
  get emitted(): number {
    return this.count;
  }

  /**
   * Emit a status snapshot: record it as a `status` trace event and keep it as
   * the latest in-memory value.
   */
  emit(update: StatusUpdate): StatusSnapshot {
    const snapshot: StatusSnapshot = {
      ts: new Date().toISOString(),
      runId: this.runId,
      state: update.state,
      ...(update.iterations !== undefined ? { iterations: update.iterations } : {}),
      ...(update.inputTokens !== undefined ? { inputTokens: update.inputTokens } : {}),
      ...(update.outputTokens !== undefined ? { outputTokens: update.outputTokens } : {}),
      ...(update.activeTool !== undefined ? { activeTool: update.activeTool } : {}),
      ...(update.note !== undefined ? { note: update.note } : {}),
    };
    this.tracer.record('status', {
      state: snapshot.state,
      ...(snapshot.iterations !== undefined ? { iterations: snapshot.iterations } : {}),
      ...(snapshot.inputTokens !== undefined ? { inputTokens: snapshot.inputTokens } : {}),
      ...(snapshot.outputTokens !== undefined ? { outputTokens: snapshot.outputTokens } : {}),
      ...(snapshot.activeTool !== undefined ? { activeTool: snapshot.activeTool } : {}),
      ...(snapshot.note !== undefined ? { note: snapshot.note } : {}),
    });
    this.latest = snapshot;
    this.count += 1;
    return snapshot;
  }
}
