/**
 * UAS — Hooked tool executor (IF-003, SE-005).
 *
 * Fires `PreToolUse` before and `PostToolUse` after every tool call, so hooks
 * (built-in, plugin, or imported ECC hooks) see the same tool surface the
 * model does. A `PreToolUse` hook that blocks (or a strict-profile hook that
 * fails) stops the call: the tool never runs and the model gets the reason.
 *
 * The wrapped executor's permission + sandbox boundary is unchanged — hooks
 * can only take a call away, never allow one the policy denies.
 */
import type { Executor, ToolResult } from '../../runtime/tool-executor.js';
import type { HooksEngine } from './index.js';
import { debug, short } from '../debug.js';

/** Payload of the tool events. `result` is present on `PostToolUse` only. */
export interface ToolHookData {
  readonly tool: string;
  readonly input: Record<string, unknown>;
  readonly result?: ToolResult;
}

export class HookedExecutor implements Executor {
  constructor(
    private readonly inner: Executor,
    private readonly hooks: HooksEngine
  ) {}

  definitions() {
    return this.inner.definitions();
  }

  async execute(name: string, input: Record<string, unknown>, signal?: AbortSignal): Promise<ToolResult> {
    const pre =
      this.hooks.countFor('PreToolUse') > 0
        ? await this.hooks.emit<ToolHookData>('PreToolUse', { tool: name, input })
        : undefined;
    if (pre?.aborted === true) {
      const reason = pre.blocked ?? pre.results.find((r) => !r.ok)?.error ?? 'hook failed';
      debug('tools', `${name} blocked by a hook: ${short(reason)}`);
      return { ok: false, output: '', error: `Blocked by a PreToolUse hook: ${reason}` };
    }
    const started = Date.now();
    const result = await this.inner.execute(name, input, signal);
    debug('tools', `${name} ${result.ok ? 'ok' : `error: ${short(result.error ?? '')}`} ${Date.now() - started}ms`);
    if (this.hooks.countFor('PostToolUse') > 0) {
      await this.hooks.emit<ToolHookData>('PostToolUse', { tool: name, input, result });
    }
    return result;
  }
}
