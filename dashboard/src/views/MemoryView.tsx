import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { MemoryEntry, MemoryHit, MemoryInput, MemoryRead } from '../api/types';
import { lockedProps } from '../components/gate';
import { Advanced } from '../components/Advanced';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

const KINDS = ['note', 'fact', 'decision', 'lesson', 'preference', 'runbook', 'context', 'handoff'];
const SCOPES = ['project', 'team', 'user'];

const EMPTY: MemoryInput = { title: '', body: '', kind: 'note', scope: 'project' };

/**
 * Memory view (CC-008, re-planned CC-025). The vault (active and superseded)
 * is the page: search sits in its title row, `+ Add memory` opens the form
 * above the list, and a row opens the memory in the side panel. The vault is
 * create-only: "Replace with new version" adds a version, the old one stays.
 */
export function MemoryView({ connection }: { connection: ConnectionState }) {
  const [entries, setEntries] = useState<readonly MemoryEntry[] | null>(null);
  const [hits, setHits] = useState<readonly MemoryHit[] | null>(null);
  const [query, setQuery] = useState('');
  const [selected, setSelected] = useState<MemoryRead | null>(null);
  const [form, setForm] = useState<MemoryInput>(EMPTY);
  const [editing, setEditing] = useState(false);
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

  const closeForm = (): void => {
    setEditing(false);
    setSupersedes(null);
    setForm(EMPTY);
  };

  async function save(): Promise<void> {
    setError(null);
    try {
      const { id } = supersedes !== null ? await api.supersedeMemory(supersedes, form) : await api.saveMemory(form);
      closeForm();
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
      <section className="sec" aria-label={t('memoryView.title')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('memoryView.title')}</h2>
          <div className="sec-tools">
            <input
              aria-label={t('memoryView.searchLabel')}
              placeholder={t('memoryView.searchPlaceholder')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void search();
              }}
            />
            <button className="row-btn" onClick={() => void search()}>
              {t('memoryView.search')}
            </button>
            {hits !== null && (
              <button
                className="link-btn"
                onClick={() => {
                  setHits(null);
                  setQuery('');
                }}
              >
                {t('memoryView.showAll')}
              </button>
            )}
            <button
              className="link-btn acc"
              aria-expanded={editing}
              onClick={() => (editing ? closeForm() : setEditing(true))}
            >
              + {t('memoryView.addTitle')}
            </button>
          </div>
        </div>

        {editing && (
          <div
            className="editor"
            role="group"
            aria-label={supersedes !== null ? t('memoryView.replaceTitle') : t('memoryView.addTitle')}
          >
            {supersedes !== null && <p className="small warn">{t('memoryView.replaceTitle')}</p>}
            <div className="form">
              <div className="field grow-field">
                <label htmlFor="mem-title">{t('memoryView.fieldTitle')}</label>
                <input
                  id="mem-title"
                  dir="auto"
                  value={form.title}
                  onChange={(e) => setForm({ ...form, title: e.target.value })}
                />
              </div>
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
            <div className="field">
              <label htmlFor="mem-body">{t('memoryView.fieldBody')}</label>
              <textarea
                id="mem-body"
                dir="auto"
                rows={5}
                value={form.body}
                onChange={(e) => setForm({ ...form, body: e.target.value })}
              />
            </div>
            <div className="actions">
              <button className="link-btn push" onClick={closeForm}>
                {t('memoryView.cancel')}
              </button>
              <button
                className="btn primary"
                {...locked}
                disabled={locked.disabled || form.title.trim() === '' || form.body.trim() === ''}
                onClick={() => void save()}
              >
                {supersedes !== null ? t('memoryView.saveVersion') : t('memoryView.save')}
              </button>
            </div>
          </div>
        )}

        {error !== null && <p className="line error">{error}</p>}
        {entries === null ? (
          <p className="line empty">{t('memoryView.loading')}</p>
        ) : rows.length === 0 ? (
          <p className="line empty">{hits !== null ? t('memoryView.noMatches') : t('memoryView.empty')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow mem-row grow-head" aria-hidden="true">
              <span>{t('memoryView.colTitle')}</span>
              <span>{t('memoryView.colKind')}</span>
              <span>{t('memoryView.colStatus')}</span>
              <span>{hits !== null ? t('memoryView.colMatch') : t('memoryView.colScope')}</span>
            </div>
            {rows.map((r) => (
              <button
                key={r.id}
                className="grow mem-row"
                aria-current={selected?.memory.id === r.id ? 'true' : undefined}
                onClick={() => void open(r.id)}
              >
                <span className="ellipsis" dir="auto">
                  {r.title}
                </span>
                <span>
                  <span className="chip">{r.kind}</span>
                </span>
                <span className={r.status === 'active' ? 'ok' : 'faint'}>{r.status}</span>
                <span className="dim ellipsis" dir="auto">
                  {r.extra}
                </span>
              </button>
            ))}
          </div>
        )}
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> uas memory search "query"
          </div>
        </Advanced>
      </section>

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
            <p className="meta">
              <strong dir="auto">{selected.memory.title}</strong>
              <span className={selected.status === 'active' ? 'ok small' : 'faint small'}>{selected.status}</span>
            </p>
            <p className="meta mono faint small">
              <span className="chip">{selected.memory.kind}</span>
              <span>{selected.memory.scope}</span>
              <span>{selected.memory.id}</span>
            </p>
            {selected.supersededBy !== undefined && (
              <p className="small">
                {t('memoryView.replacedBy')}{' '}
                <button className="link-btn acc" onClick={() => void open(selected.supersededBy!)}>
                  {t('memoryView.openNewer')}
                </button>
              </p>
            )}
            <pre className="out" dir="auto">
              {selected.memory.body}
            </pre>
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
                  setEditing(true);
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
