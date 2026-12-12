import type { ConnectionState } from '../hooks/useConnection';
import { useT, type MessageKey } from '../i18n';

const LABEL: Record<ConnectionState, MessageKey> = {
  connecting: 'pill.connecting',
  connected: 'pill.connected',
  disconnected: 'pill.disconnected',
};

/** Connection indicator pill (v3 rule 2/8: footer + header show reachability). */
export function StatusPill({ state }: { state: ConnectionState }) {
  const t = useT();
  const label = t(LABEL[state]);
  return (
    <span className={`pill ${state}`} role="status" aria-label={t('pill.aria', { state: label.toLowerCase() })}>
      <span className="dot" aria-hidden="true" />
      {label}
    </span>
  );
}
