import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { MemoryEntry, MemoryHit, MemoryInput, MemoryRead } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

const KINDS = ['note', 'fact', 'decision', 'lesson', 'preference', 'runbook', 'context', 'handoff'];
const SCOPES = ['project', 'team', 'user'];

const EMPTY: MemoryInput = { title: '', body: '', kind: 'note', scope: 'project' };

/**
 * Memory view (CC-008). Browse the whole vault (active and superseded),
 * search it, read one in the side panel, add a memory, or supersede one with
 * a new version (the vault is create-only: old versions stay, linked).
 */
export function MemoryView({ connection }: { connection: ConnectionState }) {
  const [entries, setEntries] = useState<readonly MemoryEntry[] | null>(null);
  const [hits, setHits] = useState<readonly MemoryHit[] | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<MemoryRead | null>(null);
  const [form, setForm] = useState<MemoryInput>(EMPTY);
  /** Set when the form replaces the selected memory instead of adding one. */
  const [supersedes, setSupersedes] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT();
  const locked = lockedProps(connection, t);

  const load = (): void => {
    api
      .memoryEntries()
      .then((m) => setEntries(m.entries))
      .catch((e: unknown) => setError(errText(e)));
  };
  useEffect(load, []);

  async function search(): Promise<void> {
    if (query.trim() === '') return setHits(null);
    try {
      setHits((await api.memory(query.trim())).results);
    } catch (e) {
      setError(errText(e));
    }
  }

  async function open(id: string): Promise<void> {
    try {
      setSelected(await api.memoryRead(id));
    } catch (e) {
      setError(errText(e));
    }
  }

  async function save(): Promise<void> {
    setError(null);
    try {
      const { id } = supersedes !== null ? await api.supersedeMemory(supersedes, form) : await api.saveMemory(form);
      setForm(EMPTY);
      setSupersedes(null);
      load();
      await open(id);
    } catch (e) {
      setError(errText(e));
    }
  }

  const rows: readonly { id: string; title: string; kind: string; status: string; extra: string }[] =
    hits !== null
      ? hits.map((h) => ({
          id: h.memory.id,
          title: h.memory.title,
          kind: h.memory.kind,
          status: 'active',
          extra: h.excerpt,
        }))
      : (entries ?? []).map((e) => ({ id: e.id, title: e.title, kind: e.kind, status: e.status, extra: e.scope }));

  return (
    <>
      <div>
        <div className="card">
          <h2>{t('memoryView.title')}</h2>
          <div className="row">
            <input
              aria-label={t('memoryView.searchLabel')}
              placeholder={t('memoryView.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void search();
              }}
            />
            <button className="btn" onClick={() => void search()}>
              {t('memoryView.search')}
            </button>
            {hits !== null && (
              <button
                className="btn"
                onClick={() => {
                  setHits(null);
                  setQuery('');
                }}
              >
                {t('memoryView.showAll')}
              </button>
            )}
          </div>
          {entries === null ? (
            <p className="state">{t('memoryView.loading')}</p>
          ) : rows.length === 0 ? (
            <p className="state">{hits !== null ? t('memoryView.noMatches') : t('memoryView.empty')}</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>{t('memoryView.colTitle')}</th>
                  <th>{t('memoryView.colKind')}</th>
                  <th>{t('memoryView.colStatus')}</th>
                  <th>{hits !== null ? t('memoryView.colMatch') : t('memoryView.colScope')}</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => (
                  <tr
                    key={r.id}
                    className="clickable"
                    aria-selected={selected?.memory.id === r.id}
                    tabIndex={0}
                    onClick={() => void open(r.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') void open(r.id);
                    }}
                  >
                    <td>{r.title}</td>
                    <td>{r.kind}</td>
                    <td>
                      <span className={`badge ${r.status === 'active' ? 'on' : 'off'}`}>{r.status}</span>
                    </td>
                    <td className="dim">{r.extra}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
          <div className="cli-hint">
            <span className="prompt">$</span> uas memory search "query"
          </div>
        </div>

        <div className="card">
          <h2>{supersedes !== null ? t('memoryView.replaceTitle') : t('memoryView.addTitle')}</h2>
          <div className="field">
            <label htmlFor="mem-title">{t('memoryView.fieldTitle')}</label>
            <input id="mem-title" value={form.title} onChange={(e) => setForm({ ...form, title: e.target.value })} />
          </div>
          <div className="field">
            <label htmlFor="mem-body">{t('memoryView.fieldBody')}</label>
            <textarea
              id="mem-body"
              rows={5}
              value={form.body}
              onChange={(e) => setForm({ ...form, body: e.target.value })}
            />
          </div>
          <div className="row">
            <div className="field">
              <label htmlFor="mem-kind">{t('memoryView.fieldKind')}</label>
              <select id="mem-kind" value={form.kind} onChange={(e) => setForm({ ...form, kind: e.target.value })}>
                {KINDS.map((k) => (
                  <option key={k}>{k}</option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="mem-scope">{t('memoryView.fieldScope')}</label>
              <select id="mem-scope" value={form.scope} onChange={(e) => setForm({ ...form, scope: e.target.value })}>
                {SCOPES.map((s) => (
                  <option key={s}>{s}</option>
                ))}
              </select>
            </div>
          </div>
          <div className="row">
            <button
              className="btn primary"
              {...locked}
              disabled={locked.disabled || form.title.trim() === '' || form.body.trim() === ''}
              onClick={() => void save()}
            >
              {supersedes !== null ? t('memoryView.saveVersion') : t('memoryView.save')}
            </button>
            {supersedes !== null && (
              <button
                className="btn"
                onClick={() => {
                  setSupersedes(null);
                  setForm(EMPTY);
                }}
              >
                {t('memoryView.cancel')}
              </button>
            )}
          </div>
          {error !== null && <p className="state error">{error}</p>}
        </div>
      </div>

      <aside className="panel" aria-label={t('memoryView.detail')}>
        <h2>{t('memoryView.panelTitle')}</h2>
        {selected !== null && (
          <button className="panel-close" aria-label={t('panel.close')} onClick={() => setSelected(null)}>
            ×
          </button>
        )}
        {selected === null ? (
          <p className="empty">{t('memoryView.select')}</p>
        ) : (
          <div>
            <p>
              <strong>{selected.memory.title}</strong>{' '}
              <span className={`badge ${selected.status === 'active' ? 'on' : 'off'}`}>{selected.status}</span>
            </p>
            <div className="mono dim">
              {selected.memory.kind} · {selected.memory.scope} · {selected.memory.id}
            </div>
            {selected.supersededBy !== undefined && (
              <p>
                {t('memoryView.replacedBy')}{' '}
                <button className="btn" onClick={() => void open(selected.supersededBy!)}>
                  {t('memoryView.openNewer')}
                </button>
              </p>
            )}
            <pre className="out">{selected.memory.body}</pre>
            {selected.status === 'active' && (
              <button
                className="btn"
                {...locked}
                onClick={() => {
                  setSupersedes(selected.memory.id);
                  setForm({
                    title: selected.memory.title,
                    body: selected.memory.body,
                    kind: selected.memory.kind,
                    scope: selected.memory.scope,
                  });
                }}
              >
                {t('memoryView.replace')}
              </button>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
