import type { ConnectionState } from '../hooks/useConnection';
import type { MessageKey } from '../i18n';

/**
 * True when the API is not reachable. Per v3 design rule 2, live actions
 * (Approve / Deny / Stop / agent Start-Stop) are locked — faded, aria-disabled,
 * no-op, with a "Reconnect to act on live data" tooltip — and the side panel is
 * dimmed.
 */
export function isLocked(state: ConnectionState): boolean {
  return state !== 'connected';
}

/** Attributes to spread on a control that must be locked while disconnected. */
export function lockedProps(
  state: ConnectionState,
  t: (key: MessageKey) => string
): { 'aria-disabled': boolean; title?: string; disabled: boolean } {
  if (isLocked(state)) {
    return { 'aria-disabled': true, title: t('gate.reconnect'), disabled: true };
  }
  return { 'aria-disabled': false, disabled: false };
}
