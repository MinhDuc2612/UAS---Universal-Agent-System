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
 * API explorer (CC-010, re-planned CC-025): every route of the native API, grouped by area (Phase 7e: closed until opened, open while filtering), with what this tab's role may call. A row opens the side panel,
 * which sends that call with this tab's key and shows the answer.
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

  /** Phase 7e: route groups the user opened (all open while filtering). */
  const [openAreas, setOpenAreas] = useState<ReadonlySet<string>>(new Set());
  const toggleArea = (area: string): void =>
    setOpenAreas((old) => {
      const next = new Set(old);
      if (!next.delete(area)) next.add(area);
      return next;
    });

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
  const isPicked = (r: ApiRouteInfo): boolean => picked?.method === r.method && picked.path === r.path;

  /** The routes by area (`/api/v1/<area>/…`), in the server's order. */
  const areas = new Map<string, ApiRouteInfo[]>();
  for (const r of shown) {
    const area = r.path.split('/')[3] ?? '';
    areas.set(area, [...(areas.get(area) ?? []), r]);
  }

  return (
    <>
      <section className="sec" aria-label={t('apiView.routes')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('apiView.routes')}</h2>
          <div className="sec-tools">
            {routes !== null && <span className="count">{t('apiView.count', { count: shown.length })}</span>}
            <input
              aria-label={t('apiView.filter')}
              placeholder={t('apiView.filter')}
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
            />
          </div>
        </div>
        {routes === null ? (
          <p className={error !== null ? 'line error' : 'line empty'}>{error ?? t('apiView.loading')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow route-row grow-head" aria-hidden="true">
              <span>{t('apiView.method')}</span>
              <span>{t('apiView.path')}</span>
              <span>{t('apiView.summary')}</span>
              <span>{t('apiView.role')}</span>
            </div>
            {[...areas].map(([area, list]) => {
              const open = needle !== '' || openAreas.has(area);
              return (
                <div key={area}>
                  <button className="grow api-area" aria-expanded={open} onClick={() => toggleArea(area)}>
                    <span aria-hidden="true">{open ? '▾' : '▸'}</span>
                    <span className="mono">{area}</span>
                    <span className="count">{list.length}</span>
                  </button>
                  {open &&
                    list.map((r) => (
                      <button
                        key={`${r.method} ${r.path}`}
                        className={r.allowed ? 'grow route-row' : 'grow route-row off'}
                        aria-current={isPicked(r) ? 'true' : undefined}
                        aria-label={t('apiView.tryRoute', { route: `${r.method} ${r.path}` })}
                        onClick={() => pick(r)}
                      >
                        <span className={`method method-${r.method.toLowerCase()}`}>{r.method}</span>
                        <span className="mono ellipsis">
                          <bdi>{r.path}</bdi>
                        </span>
                        <span className="ellipsis" dir="auto">
                          {r.summary}
                        </span>
                        <span className="mono dim">{r.permission}</span>
                      </button>
                    ))}
                </div>
              );
            })}
          </div>
        )}
      </section>

      <aside className="panel" aria-label={t('apiView.tryIt')}>
        <h2>{t('apiView.tryIt')}</h2>
        {picked !== null && (
          <button className="panel-close" aria-label={t('panel.close')} onClick={() => setPicked(null)}>
            ×
          </button>
        )}
        {picked === null ? (
          <p className="empty">{t('apiView.pick')}</p>
        ) : (
          <>
            <p className="meta">
              <span className={`method method-${picked.method.toLowerCase()}`}>{picked.method}</span>
              <span>{picked.summary}</span>
            </p>
            {!picked.allowed && <p className="err small">{t('apiView.notAllowed')}</p>}
            {picked.method !== 'GET' && <p className="warn small">{t('apiView.changes')}</p>}
            <div className="field">
              <label htmlFor="api-path">{t('apiView.path')}</label>
              <input id="api-path" className="mono" dir="ltr" value={path} onChange={(e) => setPath(e.target.value)} />
            </div>
            {UNFILLED.test(path) && <p className="dim small">{t('apiView.fillIn')}</p>}
            {picked.method !== 'GET' && (
              <div className="field">
                <label htmlFor="api-body">{t('apiView.body')}</label>
                <textarea
                  id="api-body"
                  className="mono"
                  dir="ltr"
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
            <div className="cli-hint" dir="ltr">
              <span className="prompt">$</span> {curl(picked.method, path, body)}
            </div>
            {error !== null && <p className="err small">{error}</p>}
            {reply !== null && (
              <>
                <p className={reply.status < 400 ? 'ok small' : 'err small'} role="status">
                  {t('apiView.status', { status: reply.status })}
                </p>
                <pre className="out" dir="ltr">
                  {pretty(reply.text)}
                </pre>
              </>
            )}
          </>
        )}
      </aside>
    </>
  );
}
