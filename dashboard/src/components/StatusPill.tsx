import type { ConnectionState } from '../hooks/useConnection';

const LABEL: Record<ConnectionState, string> = {
  connecting: 'Connecting',
  connected: 'Connected',
  disconnected: 'Disconnected',
};

/** Connection indicator pill (v3 rule 2/8: footer + header show reachability). */
export function StatusPill({ state }: { state: ConnectionState }) {
  return (
    <span className={`pill ${state}`} role="status" aria-label={`API ${LABEL[state].toLowerCase()}`}>
      <span className="dot" aria-hidden="true" />
      {LABEL[state]}
    </span>
  );
}
