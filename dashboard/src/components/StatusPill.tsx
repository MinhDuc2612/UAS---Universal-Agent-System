import type { ConnectionState } from '../hooks/useConnection';
import { useT, type MessageKey } from '../i18n';

const LABEL: Record<ConnectionState, MessageKey> = {
  connecting: 'pill.connecting',
  connected: 'pill.live',
  disconnected: 'pill.disconnected',
};

/** Header connection state (v3): ● Live, ◌ Disconnected, ◌ Connecting. */
export function StatusPill({ state }: { state: ConnectionState }) {
  const t = useT();
  const label = t(LABEL[state]);
  return (
    <span className={`live ${state}`} role="status" aria-label={t('pill.aria', { state: label.toLowerCase() })}>
      <span aria-hidden="true">{state === 'connected' ? '●' : '◌'}</span>
      {label}
    </span>
  );
}
