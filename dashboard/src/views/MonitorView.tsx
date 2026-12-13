import { useState } from 'react';
import { api } from '../api/client';
import type { RunSummary, TraceEvent } from '../api/types';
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
      <div className="card">
        <h2>{t('monitorView.runsLive')}</h2>
        {error !== null && <p className="state error">{error}</p>}
        {runs === null ? (
          <p className="state">{t('monitorView.loading')}</p>
        ) : runs.length === 0 ? (
          <p className="state">{t('monitorView.noRuns')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('monitorView.colTask')}</th>
                <th>{t('monitorView.colState')}</th>
                <th>{t('monitorView.colTools')}</th>
                <th>{t('monitorView.colRisk')}</th>
                <th>{t('monitorView.colUpdated')}</th>
              </tr>
            </thead>
            <tbody>
              {runs.map((r) => (
                <tr
                  key={r.id}
                  className="clickable"
                  aria-selected={selected === r.id}
                  tabIndex={0}
                  onClick={() => setSelected(r.id)}
                  onKeyDown={(e) => {
                    if (e.key === 'Enter') setSelected(r.id);
                  }}
                >
                  <td>{r.note || <span className="mono">{r.id.slice(0, 8)}</span>}</td>
                  <td>
                    <StateBadge state={r.state} />
                  </td>
                  <td>{r.toolCalls}</td>
                  <td className={r.risks > 0 ? 'risk' : undefined}>{r.risks}</td>
                  <td className="mono">
                    {r.updatedAt !== undefined ? new Date(r.updatedAt).toLocaleTimeString() : '—'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="cli-hint">
          <span className="prompt">$</span> ls .uas/traces
        </div>
      </div>

      <aside className="panel" aria-label={t('monitorView.runTrace')}>
        <h2>{t('monitorView.trace')}</h2>
        {active === undefined ? (
          <p className="empty">{t('monitorView.selectRun')}</p>
        ) : (
          <div>
            <p>
              {active.note} <StateBadge state={active.state} />
            </p>
            <ol className="timeline">
              {events.map((e) => (
                <li key={e.seq} className={e.kind === 'risk' || e.kind === 'error' ? 'risk' : undefined}>
                  <span className="mono">{new Date(e.ts).toLocaleTimeString()}</span> <strong>{e.kind}</strong>{' '}
                  <span className="dim">{summarize(e)}</span>
                </li>
              ))}
            </ol>
          </div>
        )}
      </aside>
    </>
  );
}

/** A state as a colored badge (shared by Monitor and Workflows). */
export function StateBadge({ state }: { state: string }) {
  const tone =
    state === 'completed' || state === 'done' || state === 'approved'
      ? 'on'
      : state === 'failed' || state === 'rejected' || state === 'stopped'
        ? 'err'
        : state === 'waiting'
          ? 'wait'
          : '';
  return <span className={`badge ${tone}`}>{state}</span>;
}

/** One short line for a trace event. */
function summarize(e: TraceEvent): string {
  const d = e.data;
  if (e.kind === 'tool.call') return String(d['tool'] ?? '');
  if (e.kind === 'tool.result')
    return `${String(d['tool'] ?? '')} ${d['ok'] === true ? 'ok' : String(d['error'] ?? 'error')}`;
  if (e.kind === 'risk') return [d['category'], d['action'], d['target']].filter(Boolean).join(' · ');
  if (e.kind === 'iteration') return `#${String(d['iteration'])} ${((d['toolCalls'] as string[]) ?? []).join(', ')}`;
  if (e.kind === 'status') return String(d['state'] ?? '');
  if (e.kind === 'run.end') return d['ok'] === true ? 'ok' : String(d['note'] ?? 'failed');
  return typeof d['note'] === 'string' ? d['note'] : '';
}
