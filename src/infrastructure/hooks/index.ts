/**
 * UAS — Hooks engine (IF-003).
 *
 * A small, deterministic event bus for the 8 canonical agent lifecycle events
 * (matching the ECC hook surface). Hooks are registered per event and fire in
 * registration order. Two strictness profiles control how hook failures are
 * handled:
 *
 * - **standard** — a throwing hook is recorded as an error but does not stop
 *   the event from reaching the remaining hooks.
 * - **strict** — a throwing hook aborts the event and the error is propagated
 *   to the caller (fail-fast).
 *
 * The engine is fully synchronous and dependency-free so it is trivially
 * testable and safe to run offline.
 */

import { debug, debugOn, short } from '../debug.js';

/** The 8 canonical hook events. */

export const HOOK_EVENTS = Object.freeze([
  'SessionStart',
  'SessionEnd',
  'UserPromptSubmit',
  'PreToolUse',
  'PostToolUse',
  'PreCompact',
  'Notification',
  'Stop',
] as const);

export type HookEvent = (typeof HOOK_EVENTS)[number];

/** Strictness profiles for hook failure handling. */
export type HookProfile = 'standard' | 'strict';

/** Payload passed to a hook. Shape is event-specific; hooks may ignore fields. */
export interface HookContext<T = unknown> {
  event: HookEvent;
  /** Event-specific payload. */
  data: T;
  /** Monotonic sequence number for this event emission. */
  seq: number;
}

/** A hook handler. May return a value captured in the result. */
export type HookHandler<T = unknown> = (ctx: HookContext<T>) => void | Promise<void>;

export interface HookRegistration {
  id: string;
  event: HookEvent;
  handler: HookHandler;
  /** Optional name for diagnostics. */
  name?: string;
}

export interface HookResult {
  event: HookEvent;
  /** Number of hooks that ran successfully. */
  ran: number;
  /** Per-hook results, in execution order. */
  results: Array<{ id: string; ok: boolean; error?: string }>;
  /** True when a strict-profile hook threw, or a hook blocked, and the event stopped. */
  aborted: boolean;
  /** Set when a hook vetoed the action this event announces (`HookBlockedError`): its reason. */
  blocked?: string;
}

/**
 * Thrown by a hook to veto the action its event announces (e.g. a
 * `PreToolUse` hook refusing a tool call). Always stops the event, in either
 * profile; the caller decides what "blocked" means for its action.
 */
export class HookBlockedError extends Error {
  constructor(reason: string) {
    super(reason);
    this.name = 'HookBlockedError';
  }
}

let registrationCounter = 0;

export class HooksEngine {
  private readonly registry = new Map<HookEvent, HookRegistration[]>();
  private readonly profile: HookProfile;
  private seq = 0;

  constructor(profile: HookProfile = 'standard') {
    this.profile = profile;
  }

  get currentProfile(): HookProfile {
    return this.profile;
  }

  /** Register a hook for an event. Returns the registration id. */
  register<T = unknown>(event: HookEvent, handler: HookHandler<T>, name?: string): string {
    const id = `hook_${String(++registrationCounter).padStart(6, '0')}`;
    if (!this.registry.has(event)) this.registry.set(event, []);
    this.registry.get(event)!.push({ id, event, handler: handler as HookHandler, ...(name ? { name } : {}) });
    return id;
  }

  /** Remove a hook by its registration id. Returns true if it existed. */
  unregister(id: string): boolean {
    for (const [event, hooks] of this.registry) {
      const index = hooks.findIndex((h) => h.id === id);
      if (index >= 0) {
        hooks.splice(index, 1);
        if (hooks.length === 0) this.registry.delete(event);
        return true;
      }
    }
    return false;
  }

  /** Number of hooks registered for an event. */
  countFor(event: HookEvent): number {
    return this.registry.get(event)?.length ?? 0;
  }

  /**
   * Emit an event, running all registered hooks in order. Honors the active
   * strictness profile for failure handling.
   */
  async emit<T = unknown>(event: HookEvent, data: T): Promise<HookResult> {
    const hooks = this.registry.get(event) ?? [];
    const results: HookResult['results'] = [];
    let aborted = false;
    let blocked: string | undefined;
    const seq = ++this.seq;

    for (const hook of hooks) {
      const label = hook.name ?? hook.id;
      const started = Date.now();
      try {
        await hook.handler({ event, data, seq });
        results.push({ id: hook.id, ok: true });
        debug('hooks', `${event} ${label} ok ${Date.now() - started}ms`);
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        results.push({ id: hook.id, ok: false, error: message });
        if (error instanceof HookBlockedError) {
          debug('hooks', `${event} ${label} blocked ${Date.now() - started}ms: ${short(message)}`);
          blocked = message;
          aborted = true;
          break; // A veto stops the event in any profile.
        }
        debug('hooks', `${event} ${label} failed ${Date.now() - started}ms: ${short(message)}`);
        if (this.profile === 'strict') {
          aborted = true;
          break; // Fail-fast: stop the event.
        }
        // standard: record and continue, but say so: no caller reads a non-veto error,
        // so without this line a plugin's broken hook fails in silence.
        if (!debugOn('hooks')) process.stderr.write(`[uas] hook ${label} failed on ${event}: ${short(message)}\n`);
      }
    }

    return {
      event,
      ran: results.filter((r) => r.ok).length,
      results,
      aborted,
      ...(blocked !== undefined ? { blocked } : {}),
    };
  }
}
