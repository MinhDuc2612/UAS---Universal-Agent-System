import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { InstallResult, MarketCapability, MarketSource } from '../api/types';
import { lockedProps } from '../components/gate';
import { Advanced } from '../components/Advanced';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT, type MessageKey } from '../i18n';

interface Props {
  connection: ConnectionState;
}

/** Values sent to the API: not translated. */
const KINDS = ['agent', 'skill', 'command', 'rule', 'context', 'hook', 'workflow', 'tool', 'memory', 'orchestration'];

const RESULT: Record<InstallResult['state'], MessageKey> = {
  installed: 'marketplaceView.installed',
  unchanged: 'marketplaceView.unchanged',
  quarantined: 'marketplaceView.quarantined',
  refused: 'marketplaceView.refused',
};

/**
 * Marketplace (CC-011, re-planned CC-025): what this server loaded comes
 * first, then the installed sources with their actions; import and sign
 * (publish) a folder open from links in the sources title. The local registry is folders on this computer: no central service.
 * Changes need the admin role; they lock while the API is disconnected.
 */
export function MarketplaceView({ connection }: Props) {
  const t = useT();
  const locked = lockedProps(connection, t);
  const [query, setQuery] = useState('');
  const [kind, setKind] = useState('');
  const [capabilities, setCapabilities] = useState<readonly MarketCapability[] | null>(null);
  const [sources, setSources] = useState<readonly MarketSource[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [source, setSource] = useState({ id: '', from: '' });
  const [publish, setPublish] = useState({ folder: '', version: '', key: '' });
  /** Which form is open under the sources title: none, import or sign. */
  const [form, setForm] = useState<'' | 'import' | 'sign'>('');
  const toggle = (f: 'import' | 'sign'): void => setForm(form === f ? '' : f);

  const load = (): void => {
    api
      .capabilities({ query, kind })
      .then((r) => {
        setCapabilities(r.capabilities);
        setSources(r.sources);
      })
      .catch((e: unknown) => setError(errText(e)));
  };
  useEffect(load, [query, kind]);

  /** Run a change, say what happened, and read the list again. A source change needs a restart to be used here. */
  async function act(work: () => Promise<string>, restart = true): Promise<void> {
    setError(null);
    setNotice(null);
    try {
      const done = await work();
      setNotice(restart ? `${done} ${t('marketplaceView.restart')}` : done);
      load();
    } catch (e) {
      setError(errText(e));
    }
  }
  const said = (r: InstallResult | undefined): string =>
    r === undefined
      ? t('marketplaceView.approved')
      : t(RESULT[r.state], { id: r.id, version: r.version, reason: r.reason ?? r.check?.problems.join('; ') ?? '' });
  const run = (id: string, action: 'update' | 'approve'): Promise<void> =>
    act(async () => said((await api.sourceAction(id, action)).result as InstallResult | undefined));

  const stateOf = (s: MarketSource): string =>
    s.quarantined !== undefined
      ? t('marketplaceView.waiting', { reason: s.quarantined.reason ?? '' })
      : s.blocked !== undefined
        ? t('marketplaceView.notUsed', { reason: s.blocked })
        : s.current !== undefined
          ? t('marketplaceView.inUse')
          : t('marketplaceView.notInUse');

  return (
    <div className="stack">
      {error !== null && <p className="lead err">{error}</p>}
      {notice !== null && (
        <p className="lead" role="status">
          {notice}
        </p>
      )}

      <section className="sec" aria-label={t('marketplaceView.browse')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('marketplaceView.browse')}</h2>
          <div className="sec-tools">
            {capabilities !== null && (
              <span className="count">{t('marketplaceView.count', { count: capabilities.length })}</span>
            )}
            <input
              aria-label={t('marketplaceView.search')}
              placeholder={t('marketplaceView.search')}
              value={query}
              onChange={(e) => setQuery(e.target.value)}
            />
            <select aria-label={t('marketplaceView.kind')} value={kind} onChange={(e) => setKind(e.target.value)}>
              <option value="">{t('marketplaceView.allKinds')}</option>
              {KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
          </div>
        </div>
        {capabilities === null ? (
          <p className="line empty">{t('marketplaceView.loading')}</p>
        ) : capabilities.length === 0 ? (
          <p className="line empty">{t('marketplaceView.noCapabilities')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow cap-row grow-head" aria-hidden="true">
              <span>{t('marketplaceView.name')}</span>
              <span>{t('marketplaceView.kind')}</span>
              <span>{t('marketplaceView.source')}</span>
              <span>{t('marketplaceView.license')}</span>
              <span>{t('marketplaceView.state')}</span>
            </div>
            {capabilities.map((c) => (
              <div className="grow cap-row" key={c.id}>
                <span className="cell-main">
                  <span className="name" dir="auto">
                    {c.name}
                  </span>
                  <span className="sub" dir="auto" title={c.description}>
                    {c.description}
                  </span>
                </span>
                <span>
                  <span className="chip">{c.kind}</span>
                </span>
                <span className="mono dim ellipsis">
                  <bdi>{c.source}</bdi>
                </span>
                <span className="mono dim">{c.license}</span>
                {c.blocked !== undefined ? (
                  <span className="warn">{t('marketplaceView.notUsed', { reason: c.blocked })}</span>
                ) : (
                  <span className="ok">{t('marketplaceView.usable')}</span>
                )}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="sec" aria-label={t('marketplaceView.sources')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('marketplaceView.sources')}</h2>
          <div className="sec-tools">
            <button className="link-btn acc" aria-expanded={form === 'import'} onClick={() => toggle('import')}>
              + {t('marketplaceView.import')}
            </button>
            <button className="link-btn acc" aria-expanded={form === 'sign'} onClick={() => toggle('sign')}>
              {t('marketplaceView.publish')}
            </button>
          </div>
        </div>

        {form === 'import' && (
          <div className="editor" role="group" aria-label={t('marketplaceView.import')}>
            <div className="form">
              <div className="field">
                <label htmlFor="source-id">{t('marketplaceView.sourceId')}</label>
                <input
                  id="source-id"
                  className="mono"
                  value={source.id}
                  onChange={(e) => setSource({ ...source, id: e.target.value })}
                  {...locked}
                />
              </div>
              <div className="field grow-field">
                <label htmlFor="source-from">{t('marketplaceView.folder')}</label>
                <input
                  id="source-from"
                  className="mono"
                  dir="ltr"
                  value={source.from}
                  onChange={(e) => setSource({ ...source, from: e.target.value })}
                  {...locked}
                />
              </div>
              <button
                className="btn primary"
                disabled={locked.disabled || source.id.trim() === '' || source.from.trim() === ''}
                onClick={() =>
                  void act(async () => said((await api.importSource(source.id.trim(), source.from.trim())).result))
                }
              >
                {t('marketplaceView.importButton')}
              </button>
            </div>
          </div>
        )}

        {form === 'sign' && (
          <div className="editor" role="group" aria-label={t('marketplaceView.publish')}>
            <p className="dim">{t('marketplaceView.publishHelp')}</p>
            <div className="form">
              <div className="field grow-field">
                <label htmlFor="publish-folder">{t('marketplaceView.folder')}</label>
                <input
                  id="publish-folder"
                  className="mono"
                  dir="ltr"
                  value={publish.folder}
                  onChange={(e) => setPublish({ ...publish, folder: e.target.value })}
                  {...locked}
                />
              </div>
              <div className="field">
                <label htmlFor="publish-version">{t('marketplaceView.version')}</label>
                <input
                  id="publish-version"
                  className="mono"
                  value={publish.version}
                  onChange={(e) => setPublish({ ...publish, version: e.target.value })}
                  {...locked}
                />
              </div>
              <div className="field grow-field">
                <label htmlFor="publish-key">{t('marketplaceView.keyFile')}</label>
                <input
                  id="publish-key"
                  className="mono"
                  dir="ltr"
                  value={publish.key}
                  onChange={(e) => setPublish({ ...publish, key: e.target.value })}
                  {...locked}
                />
              </div>
              <button
                className="btn primary"
                disabled={locked.disabled || Object.values(publish).some((v) => v.trim() === '')}
                onClick={() =>
                  void act(async () => {
                    const version = publish.version.trim();
                    const r = await api.publish({ folder: publish.folder.trim(), version, key: publish.key.trim() });
                    return t('marketplaceView.signedFiles', { files: r.result.files, version });
                  }, false)
                }
              >
                {t('marketplaceView.sign')}
              </button>
            </div>
            <p className="mono faint small" dir="ltr">
              $ uas capability keygen --out &lt;dir&gt;
            </p>
          </div>
        )}

        {sources.length === 0 ? (
          <p className="line empty">{t('marketplaceView.noSources')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow src-row grow-head" aria-hidden="true">
              <span>{t('marketplaceView.source')}</span>
              <span>{t('marketplaceView.version')}</span>
              <span>{t('marketplaceView.state')}</span>
              <span />
            </div>
            {sources.map((s) => {
              const shown = s.quarantined ?? s.current;
              return (
                <div className="grow src-row" key={s.id}>
                  <span className="cell-main">
                    <span className="name mono">{s.id}</span>
                    <span className="sub mono" title={s.from}>
                      <bdi>{s.from}</bdi>
                    </span>
                  </span>
                  <span className="mono">
                    {shown?.version ?? '—'}{' '}
                    {shown !== undefined && (
                      <span className={shown.signed ? 'ok small' : 'faint small'}>
                        {t(shown.signed ? 'marketplaceView.signed' : 'marketplaceView.unsigned')}
                      </span>
                    )}
                  </span>
                  <span className={s.quarantined !== undefined ? 'warn' : s.blocked !== undefined ? 'err' : 'dim'}>
                    {stateOf(s)}
                  </span>
                  <span className="row-actions">
                    {s.quarantined !== undefined && (
                      <button className="row-btn on" {...locked} onClick={() => void run(s.id, 'approve')}>
                        {t('marketplaceView.approve')}
                      </button>
                    )}
                    <button className="row-btn" {...locked} onClick={() => void run(s.id, 'update')}>
                      {t('marketplaceView.update')}
                    </button>
                    {s.previous !== undefined && (
                      <button
                        className="row-btn"
                        {...locked}
                        onClick={() =>
                          void act(async () => {
                            const r = (await api.sourceAction(s.id, 'rollback')).result as { to: string };
                            return t('marketplaceView.rolledBack', { id: s.id, version: r.to });
                          })
                        }
                      >
                        {t('marketplaceView.rollback')}
                      </button>
                    )}
                    <button
                      className="link-btn"
                      {...locked}
                      onClick={() =>
                        void act(async () => {
                          await api.removeSource(s.id);
                          return t('marketplaceView.removed', { id: s.id });
                        })
                      }
                    >
                      {t('marketplaceView.remove')}
                    </button>
                  </span>
                </div>
              );
            })}
          </div>
        )}
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> uas capability install &lt;name&gt; &lt;folder&gt;
          </div>
        </Advanced>
      </section>
    </div>
  );
}
