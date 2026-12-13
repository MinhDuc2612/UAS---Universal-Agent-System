import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { InstallResult, MarketCapability, MarketSource } from '../api/types';
import { lockedProps } from '../components/gate';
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
 * Marketplace (CC-011): browse what this server loaded, import a source
 * folder, approve / update / roll back / remove it, and sign (publish) a
 * folder. The local registry is folders on this computer: no central service.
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
    <div>
      {error !== null && <p className="state error">{error}</p>}
      {notice !== null && (
        <p className="state" role="status">
          {notice}
        </p>
      )}

      <div className="card">
        <h2>{t('marketplaceView.sources')}</h2>
        {sources.length === 0 ? (
          <p className="state">{t('marketplaceView.noSources')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('marketplaceView.source')}</th>
                <th>{t('marketplaceView.version')}</th>
                <th>{t('marketplaceView.state')}</th>
                <th>
                  <span className="sr-only">{t('marketplaceView.actions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sources.map((s) => {
                const shown = s.quarantined ?? s.current;
                return (
                  <tr key={s.id}>
                    <td>
                      {s.id}{' '}
                      <span className="mono dim">
                        <bdi>{s.from}</bdi>
                      </span>
                    </td>
                    <td className="mono">
                      {shown?.version ?? '—'}{' '}
                      {shown !== undefined && (
                        <span className={`badge ${shown.signed ? 'on' : 'off'}`}>
                          {t(shown.signed ? 'marketplaceView.signed' : 'marketplaceView.unsigned')}
                        </span>
                      )}
                    </td>
                    <td>{stateOf(s)}</td>
                    <td className="row">
                      {s.quarantined !== undefined && (
                        <button className="btn primary" {...locked} onClick={() => void run(s.id, 'approve')}>
                          {t('marketplaceView.approve')}
                        </button>
                      )}
                      <button className="btn" {...locked} onClick={() => void run(s.id, 'update')}>
                        {t('marketplaceView.update')}
                      </button>
                      {s.previous !== undefined && (
                        <button
                          className="btn"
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
                        className="btn"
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
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
      </div>

      <div className="card">
        <h2>{t('marketplaceView.import')}</h2>
        <div className="field">
          <label htmlFor="source-id">{t('marketplaceView.sourceId')}</label>
          <input
            id="source-id"
            value={source.id}
            onChange={(e) => setSource({ ...source, id: e.target.value })}
            {...locked}
          />
        </div>
        <div className="field">
          <label htmlFor="source-from">{t('marketplaceView.folder')}</label>
          <input
            id="source-from"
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
        <div className="cli-hint">
          <span className="prompt">$</span> uas capability install &lt;name&gt; &lt;folder&gt;
        </div>
      </div>

      <div className="card">
        <h2>{t('marketplaceView.browse')}</h2>
        <div className="row">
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
        {capabilities === null ? (
          <p className="state">{t('marketplaceView.loading')}</p>
        ) : capabilities.length === 0 ? (
          <p className="state">{t('marketplaceView.noCapabilities')}</p>
        ) : (
          <>
            <p className="state">{t('marketplaceView.count', { count: capabilities.length })}</p>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('marketplaceView.name')}</th>
                  <th>{t('marketplaceView.kind')}</th>
                  <th>{t('marketplaceView.source')}</th>
                  <th>{t('marketplaceView.license')}</th>
                  <th>{t('marketplaceView.state')}</th>
                </tr>
              </thead>
              <tbody>
                {capabilities.map((c) => (
                  <tr key={c.id}>
                    <td>
                      {c.name} <span className="dim">{c.description}</span>
                    </td>
                    <td>{c.kind}</td>
                    <td className="mono">
                      <bdi>{c.source}</bdi>
                    </td>
                    <td className="mono">{c.license}</td>
                    <td>
                      {c.blocked !== undefined
                        ? t('marketplaceView.notUsed', { reason: c.blocked })
                        : t('marketplaceView.usable')}
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>

      <div className="card">
        <h2>{t('marketplaceView.publish')}</h2>
        <p className="state">{t('marketplaceView.publishHelp')}</p>
        <div className="field">
          <label htmlFor="publish-folder">{t('marketplaceView.folder')}</label>
          <input
            id="publish-folder"
            value={publish.folder}
            onChange={(e) => setPublish({ ...publish, folder: e.target.value })}
            {...locked}
          />
        </div>
        <div className="field">
          <label htmlFor="publish-version">{t('marketplaceView.version')}</label>
          <input
            id="publish-version"
            value={publish.version}
            onChange={(e) => setPublish({ ...publish, version: e.target.value })}
            {...locked}
          />
        </div>
        <div className="field">
          <label htmlFor="publish-key">{t('marketplaceView.keyFile')}</label>
          <input
            id="publish-key"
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
        <div className="cli-hint">
          <span className="prompt">$</span> uas capability keygen --out &lt;dir&gt;
        </div>
      </div>
    </div>
  );
}
