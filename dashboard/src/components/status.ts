import type { TaskState } from '../api/types';
import type { MessageKey } from '../i18n';

/** A task state as the v3 design shows it; `idle` = no task now, `stale` = running, but the data is not live. */
export type ShownState = TaskState | 'idle' | 'stale';

/** v3 `ST`: glyph, colour class (`.st-*` in styles.css) and word for each state. */
export const ST: Readonly<Record<ShownState, { glyph: string; cls: string; label: MessageKey }>> = {
  running: { glyph: '▶', cls: 'st-running', label: 'state.running' },
  blocked: { glyph: '⏸', cls: 'st-blocked', label: 'state.blocked' },
  failed: { glyph: '✕', cls: 'st-failed', label: 'state.failed' },
  idle: { glyph: '○', cls: 'st-idle', label: 'state.idle' },
  stale: { glyph: '◌', cls: 'st-stale', label: 'state.stale' },
  done: { glyph: '✓', cls: 'st-done', label: 'state.done' },
};

/** While disconnected, a running task shows as stale: nobody knows if it still runs (v3). */
export function shownState(state: ShownState, live: boolean): ShownState {
  return !live && state === 'running' ? 'stale' : state;
}
