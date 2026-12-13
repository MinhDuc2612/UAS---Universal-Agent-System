import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ChatMessage, SessionDetail, SessionSummary } from '../api/types';
import { useT } from '../i18n';

/**
 * Sessions view (CC-002). Lists sessions; selecting one loads its messages
 * into the side panel (v3 rule 1: a side panel with the session trace). The
 * panel is dimmed while the API is unreachable (handled by the App shell).
 * Returns a fragment: [list, side panel] for the two-column `.view` grid.
 */
export function SessionsView() {
  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(null);
  const [selected, setSelected] = useState<SessionDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loadingDetail, setLoadingDetail] = useState(false);
  const t = useT();

  useEffect(() => {
    let alive = true;
    api
      .sessions()
      .then((s) => alive && setSessions(s.sessions))
      .catch((e: unknown) => alive && setError(e instanceof Error ? e.message : String(e)));
    return () => {
      alive = false;
    };
  }, []);

  // Esc closes the side panel.
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape') setSelected(null);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);

  async function openSession(id: string) {
    setLoadingDetail(true);
    try {
      const { session } = await api.session(id);
      setSelected(session);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setLoadingDetail(false);
    }
  }

  return (
    <>
      <div className="card">
        <h2>{t('sessionsView.title')}</h2>
        {error !== null && <p className="state error">{error}</p>}
        {sessions === null ? (
          <p className="state">{t('sessionsView.loading')}</p>
        ) : sessions.length === 0 ? (
          <p className="state">{t('sessionsView.noSessions')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('sessionsView.colSession')}</th>
                <th>{t('sessionsView.colModel')}</th>
                <th>{t('sessionsView.colMessages')}</th>
                <th>{t('sessionsView.colUpdated')}</th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr
                  key={s.id}
                  className="clickable"
                  aria-selected={selected?.id === s.id}
                  tabIndex={0}
                  onClick={() => void openSession(s.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') void openSession(s.id);
                  }}
                >
                  <td className="mono">{shortId(s.id)}</td>
                  <td>{s.model ?? '—'}</td>
                  <td>{s.messageCount}</td>
                  <td className="mono">{new Date(s.updatedAt).toLocaleString()}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="cli-hint">
          <span className="prompt">$</span> uas chat "message" [--session &lt;id&gt;]
        </div>
      </div>

      <aside className="panel" aria-label={t('sessionsView.detail')}>
        <h2>{t('sessionsView.trace')}</h2>
        {loadingDetail ? (
          <p className="state">{t('sessionsView.loadingDetail')}</p>
        ) : selected === null ? (
          <p className="empty">{t('sessionsView.selectSession')}</p>
        ) : (
          <div>
            <div className="mono" style={{ color: 'var(--dim)', marginBottom: 10 }}>
              {selected.id}
            </div>
            {selected.messages.map((m, i) => (
              <MessageRow key={i} message={m} />
            ))}
          </div>
        )}
      </aside>
    </>
  );
}

function MessageRow({ message }: { message: ChatMessage }) {
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n');
  const toolCalls = message.content.filter((b) => b.type === 'toolCall');
  return (
    <div className="msg">
      <div className="role">{message.role}</div>
      {text !== '' && <div className="body">{text}</div>}
      {toolCalls.map((tc) => (
        <div key={tc.id} className="mono" style={{ color: 'var(--dim)', marginTop: 6 }}>
          ⚙ {tc.name}
        </div>
      ))}
    </div>
  );
}

function shortId(id: string): string {
  return id.length > 12 ? `${id.slice(0, 8)}…` : id;
}
