/**
 * UAS — Tracing tool executor (IF-002).
 *
 * A thin decorator around the RT-002 `ToolExecutor`. It runs every tool call
 * through the wrapped executor (so permissions + sandbox are unchanged) and
 * records a `tool.call` + `tool.result` trace event per invocation. Policy
 * denials and failures are mirrored to the risk ledger so governance events
 * are captured in one place.
 *
 * The decorator is behavior-preserving: it returns the wrapped executor's
 * `ToolResult` untouched and exposes the same `definitions()` / `toolNames`
 * surface, so it is a drop-in for the agent loop.
 */
import type { Executor, ToolResult } from '../../runtime/tool-executor.js';
import type { AuditLog } from '../../security/audit-log.js';
import type { Tracer } from './tracer.js';
import type { RiskLedger } from './risk-ledger.js';

export interface TracingExecutorOptions {
  /** The executor to wrap. */
  readonly executor: Executor;
  readonly tracer: Tracer;
  readonly risk?: RiskLedger;
  /** SG-012: each tool call is also an audit entry (long inputs shortened). */
  readonly audit?: AuditLog;
  /** Who started the run (server mode: the signed-in user), recorded on each audit entry. */
  readonly actor?: string;
}

/**
 * Wraps a `ToolExecutor` to trace every tool call (IF-002).
 */
export class TracingExecutor {
  private readonly executor: Executor;
  private readonly tracer: Tracer;
  private readonly risk: RiskLedger | undefined;
  private readonly audit: AuditLog | undefined;
  private readonly actor: string | undefined;

  constructor(options: TracingExecutorOptions) {
    this.executor = options.executor;
    this.tracer = options.tracer;
    this.risk = options.risk;
    this.audit = options.audit;
    this.actor = options.actor;
  }

  /** Tool names (delegates to the wrapped executor). */
  get toolNames(): readonly string[] {
    return this.executor.definitions().map((d) => d.name);
  }

  /** Tool schemas for the model (delegates to the wrapped executor). */
  definitions() {
    return this.executor.definitions();
  }

  /**
   * Execute a tool, tracing the call and result. The wrapped executor's
   * permission + sandbox boundary is fully preserved.
   */
  async execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    this.tracer.record('tool.call', { tool: name, input });
    const result = await this.executor.execute(name, input, signal);
    this.tracer.record('tool.result', {
      tool: name,
      ok: result.ok,
      output: result.output.slice(0, 4000), // RT-014: replay reuses it instead of re-running the tool
      ...(result.error !== undefined ? { error: result.error } : {}),
    });
    this.audit?.recordAction('tool.call', {
      ...(this.actor !== undefined ? { actor: this.actor } : {}),
      target: name,
      outcome: result.ok ? 'ok' : 'error',
      context: {
        input: Object.fromEntries(
          Object.entries(input).map(([k, v]) => [
            k,
            typeof v === 'string' && v.length > 200 ? `${v.slice(0, 200)}…` : v,
          ])
        ),
        ...(result.error !== undefined ? { error: result.error } : {}),
      },
    });
    if (!result.ok) {
      this.risk?.record({
        severity: 'warn',
        category: 'tool.denied',
        action: name,
        outcome: 'denied',
        ...(result.error !== undefined ? { context: { reason: result.error } } : {}),
      });
    }
    return result;
  }
}
