import type { ConnectionState } from '../hooks/useConnection';

/**
 * True when the API is not reachable. Per v3 design rule 2, live actions
 * (Approve / Deny / Stop / agent Start-Stop) are locked — faded, aria-disabled,
 * no-op, with a "Reconnect to act on live data" tooltip — and the side panel is
 * dimmed.
 */
export function isLocked(state: ConnectionState): boolean {
  return state !== 'connected';
}

export const LOCK_TOOLTIP = 'Reconnect to act on live data';

/** Attributes to spread on a control that must be locked while disconnected. */
export function lockedProps(state: ConnectionState): { 'aria-disabled': boolean; title?: string; disabled: boolean } {
  if (isLocked(state)) {
    return { 'aria-disabled': true, title: LOCK_TOOLTIP, disabled: true };
  }
  return { 'aria-disabled': false, disabled: false };
}
