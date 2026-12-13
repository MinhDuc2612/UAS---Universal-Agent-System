import { useState } from 'react';
import { ST, shortId, shownState, type SessionRow } from '../components/status';
import { useT, type MessageKey } from '../i18n';

type Filter = 'all' | 'running' | 'blocked' | 'failed';

const FILTERS: Array<[Filter, MessageKey]> = [
  ['all', 'sessionsView.filterAll'],
  ['running', 'sessionsView.filterRunning'],
  ['blocked', 'sessionsView.filterBlocked'],
  ['failed', 'sessionsView.filterFailed'],
];

const COLS: MessageKey[] = [
  'workflowsView.colStatus',
  'sessionsView.colId',
  'monitorView.colTask',
  'agentsView.colAgent',
  'sessionsView.colIter',
  'orgView.colCost',
];

/**
 * Sessions page (CC-002; v3 layout CC-022): filter tabs and one row per
 * session (sessions joined with the server's tasks, see `sessionRows`). A row
 * opens the session in the side panel (App). Cost per session is not recorded
 * by the runtime, so that column shows `—`.
 */
export function SessionsView({
  rows,
  live,
  selected,
  onOpen,
}: {
  /** `null` until the first answer. */
  rows: readonly SessionRow[] | null;
  live: boolean;
  selected: string | null;
  onOpen: (key: string) => void;
}) {
  const t = useT();
  const [filter, setFilter] = useState<Filter>('all');
  const shown = (rows ?? []).filter((r) => filter === 'all' || r.state === filter);

  return (
    <div className="sessions">
      <div className="filters" role="group" aria-label={t('sessionsView.filters')}>
        {FILTERS.map(([key, label]) => (
          <button key={key} aria-pressed={filter === key} onClick={() => setFilter(key)}>
            {t(label)}
          </button>
        ))}
      </div>
      <div className="sess-table">
        {/* The rows are buttons that read out their own text; the header is for the eye. */}
        <div className="sess-row sess-head" aria-hidden="true">
          {COLS.map((c) => (
            <span key={c}>{t(c)}</span>
          ))}
        </div>
        {rows === null ? (
          <p className="line empty">{t('sessionsView.loading')}</p>
        ) : shown.length === 0 ? (
          <p className="line empty">{t('statusView.noActive')}</p>
        ) : (
          shown.map((r) => {
            const s = ST[shownState(r.state, live)];
            return (
              <button
                key={r.key}
                className="sess-row"
                aria-current={selected === r.key ? 'true' : undefined}
                onClick={() => onOpen(r.key)}
              >
                <span className={`nowrap ${s.cls}`}>
                  {s.glyph} {t(s.label)}
                </span>
                <span className="mono faint">{shortId(r.key)}</span>
                <span className="ellipsis" title={r.task} dir="auto">
                  {r.task}
                </span>
                <span className="mono ink2 ellipsis">{r.agent ?? '—'}</span>
                <span className="mono dim">{r.iteration ?? '—'}</span>
                <span className="mono dim">—</span>
              </button>
            );
          })
        )}
      </div>
    </div>
  );
}
