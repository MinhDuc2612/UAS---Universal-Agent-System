import { useState } from 'react';
import { api } from '../api/client';
import type { RunSummary, TraceEvent } from '../api/types';
import { ST, traceText } from '../components/status';
import { Advanced } from '../components/Advanced';
import { errText, usePoll } from '../hooks/usePoll';
import { useT } from '../i18n';

const LIVE_MS = 2000;

/**
 * Monitor view (CC-009). Live list of traced runs (`<project>/.uas/traces`)
 * with state, tool calls and risk events; selecting one streams its trace
 * into the side panel. Both poll while open. Risk events are marked red.
 */
export function MonitorView() {
  const [runs, setRuns] = useState<readonly RunSummary[] | null>(null);
  const [selected, setSelected] = useState<string | null>(null);
  const [events, setEvents] = useState<readonly TraceEvent[]>([]);
  const [error, setError] = useState<string | null>(null);
  const t = useT();

  usePoll(() => {
    api
      .runs()
      .then((r) => {
        setRuns(r.runs);
        setError(null);
      })
      .catch((e: unknown) => setError(errText(e)));
  }, LIVE_MS);

  usePoll(
    () => {
      if (selected === null) return;
      api
        .run(selected)
        .then((r) => setEvents(r.events))
        .catch((e: unknown) => setError(errText(e)));
    },
    LIVE_MS,
    selected !== null
  );

  const active = runs?.find((r) => r.id === selected);

  return (
    <>
      <section className="sec" aria-label={t('monitorView.runsLive')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('monitorView.runsLive')}</h2>
          {runs !== null && <span className="count">{runs.length}</span>}
        </div>
        {error !== null && <p className="line error">{error}</p>}
        {runs === null ? (
          <p className="line empty">{t('monitorView.loading')}</p>
        ) : runs.length === 0 ? (
          <p className="line empty">{t('monitorView.noRuns')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow run-row grow-head" aria-hidden="true">
              <span>{t('monitorView.colState')}</span>
              <span>{t('monitorView.colTask')}</span>
              <span>{t('monitorView.colTools')}</span>
              <span>{t('monitorView.colRisk')}</span>
              <span>{t('monitorView.colUpdated')}</span>
            </div>
            {runs.map((r) => (
              <button
                key={r.id}
                className="grow run-row"
                aria-current={selected === r.id ? 'true' : undefined}
                onClick={() => setSelected(r.id)}
              >
                <StateBadge state={r.state} />
                <span className="ellipsis" dir="auto" title={r.note}>
                  {r.note || <span className="mono faint">{r.id.slice(0, 8)}</span>}
                </span>
                <span className="mono dim">{r.toolCalls}</span>
                <span className={r.risks > 0 ? 'mono err' : 'mono dim'}>{r.risks}</span>
                <span className="mono dim">
                  <bdi>{r.updatedAt !== undefined ? new Date(r.updatedAt).toLocaleTimeString() : '—'}</bdi>
                </span>
              </button>
            ))}
          </div>
        )}
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> ls .uas/traces
          </div>
        </Advanced>
      </section>

      <aside className="panel" aria-label={t('monitorView.runTrace')}>
        <h2>{t('monitorView.trace')}</h2>
        {selected !== null && (
          <button className="panel-close" aria-label={t('panel.close')} onClick={() => setSelected(null)}>
            ×
          </button>
        )}
        {active === undefined ? (
          <p className="empty">{t('monitorView.selectRun')}</p>
        ) : (
          <div>
            <p className="meta">
              <StateBadge state={active.state} />
              <span dir="auto">{active.note}</span>
            </p>
            <ol className="timeline">
              {events.map((e) => (
                <li key={e.seq} className={e.kind === 'risk' || e.kind === 'error' ? 'risk' : undefined}>
                  <span className="mono">{new Date(e.ts).toLocaleTimeString()}</span> <strong>{e.kind}</strong>{' '}
                  <span className="dim">{traceText(e)}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </aside>
    </>
  );
}

/** A run, workflow or stage state the v3 way: ST glyph and colour, then the word (shared by Monitor and Workflows). */
export function StateBadge({ state }: { state: string }) {
  const st =
    state === 'completed' || state === 'done' || state === 'approved'
      ? ST.done
      : state === 'failed' || state === 'rejected'
        ? ST.failed
        : state === 'waiting' || state === 'blocked'
          ? ST.blocked
          : state === 'running'
            ? ST.running
            : ST.idle;
  return (
    <span className={`nowrap ${st.cls}`}>
      <span aria-hidden="true">{st.glyph}</span> <span>{state}</span>
    </span>
  );
}
