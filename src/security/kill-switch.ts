/**
 * UAS — Administrative emergency kill switch (SG-016).
 *
 * One flag file, `<UAS home>/killswitch.json`, halts every agent run on the
 * machine: the CLI, the server, and workers all poll it. While it is engaged:
 *   - each running run is aborted (model call + in-flight tool call) within ~250 ms
 *   - new runs are refused
 *   - sessions keep every message, so a run resumes after release (same sessionId)
 * Engage and release are audited; release lets agents run again.
 */
import { existsSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { AuditLog } from './audit-log.js';
import { writePrivate } from './secrets.js';

export interface KillState {
  readonly engaged: boolean;
  readonly by?: string;
  readonly at?: string;
  readonly reason?: string;
}

export interface KillSwitchOptions {
  /** The UAS home directory (shared by every UAS process of this user). */
  readonly dir: string;
  readonly audit?: AuditLog;
  /** How often running processes look at the flag. Default 250 ms (SG-016 needs < 1 s). */
  readonly pollMs?: number;
}

export class KillSwitchEngaged extends Error {
  constructor(state: KillState) {
    super(
      `Kill switch is engaged${state.by ? ` by ${state.by}` : ''}${state.reason ? ` (${state.reason})` : ''}. ` +
        'All agent runs are stopped. Release it: uas kill --release'
    );
    this.name = 'KillSwitchEngaged';
  }
}

export class KillSwitch {
  private readonly path: string;
  private readonly audit: AuditLog | undefined;
  private readonly pollMs: number;
  private readonly runs = new Set<AbortController>();
  private timer: NodeJS.Timeout | undefined;

  constructor(options: KillSwitchOptions) {
    this.path = join(options.dir, 'killswitch.json');
    this.audit = options.audit;
    this.pollMs = options.pollMs ?? 250;
  }

  state(): KillState {
    if (!existsSync(this.path)) return { engaged: false };
    try {
      return { ...(JSON.parse(readFileSync(this.path, 'utf8')) as Omit<KillState, 'engaged'>), engaged: true };
    } catch {
      return { engaged: true }; // a damaged flag still means stop
    }
  }

  engaged(): boolean {
    return existsSync(this.path);
  }

  /** Stop everything now (this process at once; other processes at their next poll). */
  engage(actor: string, reason?: string): KillState {
    const state = { by: actor, at: new Date().toISOString(), ...(reason ? { reason } : {}) };
    mkdirSync(join(this.path, '..'), { recursive: true });
    writePrivate(this.path, `${JSON.stringify(state, null, 2)}\n`);
    this.audit?.record({
      actor,
      action: 'killswitch.engage',
      target: 'all-agents',
      outcome: 'ok',
      context: { ...(reason ? { reason } : {}) },
    });
    this.abortAll();
    return { ...state, engaged: true };
  }

  /** Let agents run again. Stopped runs resume by continuing their session. */
  release(actor: string): boolean {
    if (!this.engaged()) return false;
    rmSync(this.path, { force: true });
    this.audit?.record({ actor, action: 'killswitch.release', target: 'all-agents', outcome: 'ok' });
    return true;
  }

  /**
   * Register a run. Throws when engaged; otherwise returns the run's signal
   * (aborted on engage, or when `parent` aborts) and a function to call when
   * the run ends.
   */
  track(parent?: AbortSignal): { signal: AbortSignal; done: () => void } {
    const state = this.state();
    if (state.engaged) throw new KillSwitchEngaged(state);
    const controller = new AbortController();
    this.runs.add(controller);
    this.timer ??= setInterval(() => {
      if (this.engaged()) this.abortAll();
    }, this.pollMs).unref();
    const done = (): void => {
      this.runs.delete(controller);
      if (this.runs.size === 0 && this.timer !== undefined) {
        clearInterval(this.timer);
        this.timer = undefined;
      }
    };
    return { signal: parent !== undefined ? AbortSignal.any([parent, controller.signal]) : controller.signal, done };
  }

  private abortAll(): void {
    if (this.runs.size === 0) return;
    const count = this.runs.size;
    for (const run of this.runs) run.abort(new KillSwitchEngaged(this.state()));
    this.runs.clear();
    this.audit?.record({ action: 'killswitch.abort', target: 'all-agents', outcome: 'ok', context: { runs: count } });
  }
}
