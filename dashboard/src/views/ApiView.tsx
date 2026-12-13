import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ApiRouteInfo } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

interface Props {
  connection: ConnectionState;
}

/** A path part still to fill in, such as `:id`. */
const UNFILLED = /\/:\w+/;
/** Only this server's API: a path such as `//other.site/` would send this tab's key to another site. */
const OWN_API = /^\/api\/v1\//;

/** The answer as indented JSON when it is JSON. */
function pretty(text: string): string {
  try {
    return JSON.stringify(JSON.parse(text), null, 2);
  } catch {
    return text;
  }
}

/** The same call as a curl command, with the key in $UAS_API_KEY. */
function curl(method: string, path: string, body: string): string {
  const data =
    method !== 'GET' && body.trim() !== ''
      ? ` -H "content-type: application/json" -d '${body.replace(/'/g, `'\\''`)}'`
      : '';
  return `curl -X ${method} "${window.location.origin}${path}" -H "authorization: Bearer $UAS_API_KEY"${data}`;
}

/**
 * API explorer (CC-010): every route of the native API, with what this tab's
 * role may call, and a form that sends one call with this tab's key.
 */
export function ApiView({ connection }: Props) {
  const t = useT();
  const locked = lockedProps(connection, t);
  const [routes, setRoutes] = useState<readonly ApiRouteInfo[] | null>(null);
  const [filter, setFilter] = useState('');
  const [picked, setPicked] = useState<ApiRouteInfo | null>(null);
  const [path, setPath] = useState('');
  const [body, setBody] = useState('');
  const [reply, setReply] = useState<{ status: number; text: string } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    api
      .routes()
      .then((r) => setRoutes(r.routes))
      .catch((e: unknown) => setError(errText(e)));
  }, []);

  const pick = (r: ApiRouteInfo): void => {
    setPicked(r);
    setPath(r.path);
    setBody(r.body !== undefined ? JSON.stringify(r.body, null, 2) : '');
    setReply(null);
    setError(null);
  };

  async function send(route: ApiRouteInfo): Promise<void> {
    if (!OWN_API.test(path)) {
      setError(t('apiView.apiOnly'));
      return;
    }
    let parsed: unknown;
    if (route.method !== 'GET') {
      try {
        parsed = body.trim() === '' ? {} : JSON.parse(body);
      } catch {
        setError(t('apiView.badJson'));
        return;
      }
    }
    setError(null);
    setSending(true);
    try {
      setReply(await api.call(route.method, path, parsed));
    } catch (e) {
      setError(errText(e));
    } finally {
      setSending(false);
    }
  }

  const needle = filter.trim().toLowerCase();
  const shown = (routes ?? []).filter((r) => `${r.method} ${r.path} ${r.summary}`.toLowerCase().includes(needle));

  return (
    <div>
      <div className="card">
        <h2>{t('apiView.tryIt')}</h2>
        {picked === null ? (
          <p className="state">{t('apiView.pick')}</p>
        ) : (
          <>
            <p className="state">
              <span className="mono">{picked.method}</span> {picked.summary}
            </p>
            {!picked.allowed && <p className="state error">{t('apiView.notAllowed')}</p>}
            {picked.method !== 'GET' && <p className="state">{t('apiView.changes')}</p>}
            <div className="field">
              <label htmlFor="api-path">{t('apiView.path')}</label>
              <input id="api-path" className="mono" value={path} onChange={(e) => setPath(e.target.value)} />
            </div>
            {UNFILLED.test(path) && <p className="state">{t('apiView.fillIn')}</p>}
            {picked.method !== 'GET' && (
              <div className="field">
                <label htmlFor="api-body">{t('apiView.body')}</label>
                <textarea
                  id="api-body"
                  className="mono"
                  rows={6}
                  value={body}
                  onChange={(e) => setBody(e.target.value)}
                />
              </div>
            )}
            <button
              className="btn primary"
              {...locked}
              disabled={locked.disabled || sending || !picked.allowed || UNFILLED.test(path)}
              onClick={() => void send(picked)}
            >
              {sending ? t('apiView.sending') : t('apiView.send')}
            </button>
            <div className="cli-hint">
              <span className="prompt">$</span> {curl(picked.method, path, body)}
            </div>
            {error !== null && <p className="state error">{error}</p>}
            {reply !== null && (
              <>
                <p className="state" role="status">
                  {t('apiView.status', { status: reply.status })}
                </p>
                <pre className="mono">{pretty(reply.text)}</pre>
              </>
            )}
          </>
        )}
      </div>

      <div className="card">
        <h2>{t('apiView.routes')}</h2>
        <input
          aria-label={t('apiView.filter')}
          placeholder={t('apiView.filter')}
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
        />
        {routes === null ? (
          <p className="state">{error ?? t('apiView.loading')}</p>
        ) : (
          <>
            <p className="state">{t('apiView.count', { count: shown.length })}</p>
            <table className="table">
              <thead>
                <tr>
                  <th>{t('apiView.method')}</th>
                  <th>{t('apiView.path')}</th>
                  <th>{t('apiView.summary')}</th>
                  <th>{t('apiView.role')}</th>
                  <th>
                    <span className="sr-only">{t('apiView.actions')}</span>
                  </th>
                </tr>
              </thead>
              <tbody>
                {shown.map((r) => (
                  <tr key={`${r.method} ${r.path}`} className={r.allowed ? undefined : 'dim'}>
                    <td className="mono">{r.method}</td>
                    <td className="mono">
                      <bdi>{r.path}</bdi>
                    </td>
                    <td>{r.summary}</td>
                    <td className="mono">{r.permission}</td>
                    <td>
                      <button
                        className="btn"
                        aria-label={t('apiView.tryRoute', { route: `${r.method} ${r.path}` })}
                        onClick={() => pick(r)}
                      >
                        {t('apiView.try')}
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </>
        )}
      </div>
    </div>
  );
}
