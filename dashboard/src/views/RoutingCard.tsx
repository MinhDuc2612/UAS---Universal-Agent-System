import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ModelInfo, Route, RoutingInfo } from '../api/types';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

/**
 * Routing card (CC-005). Edit the default model and the model routes in
 * `~/.uas/config.json`. The server checks them before it writes and keeps
 * every other key (API keys too). The running server keeps its loaded config,
 * so a change applies after `uas serve` restarts; the card says when they differ.
 */
export function RoutingCard({ models }: { models: readonly ModelInfo[] }) {
  const [info, setInfo] = useState<RoutingInfo | null>(null);
  const [defaultModel, setDefaultModel] = useState('');
  const [routes, setRoutes] = useState('[]');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const t = useT();

  const load = (): void => {
    api
      .routing()
      .then((r) => {
        setInfo(r);
        setDefaultModel(r.saved.defaultModel ?? '');
        setRoutes(JSON.stringify(r.saved.routes, null, 2));
      })
      .catch((e: unknown) => setMessage({ ok: false, text: errText(e) }));
  };
  useEffect(load, []);

  async function save(): Promise<void> {
    let parsed: Route[];
    try {
      parsed = JSON.parse(routes) as Route[];
    } catch {
      return setMessage({ ok: false, text: t('routingCard.invalidJson') });
    }
    try {
      await api.saveRouting({ defaultModel: defaultModel.trim() === '' ? null : defaultModel.trim(), routes: parsed });
      setMessage({ ok: true, text: t('routingCard.saved') });
      load();
    } catch (e) {
      setMessage({ ok: false, text: errText(e) });
    }
  }

  const pending = info !== null && JSON.stringify(info.saved) !== JSON.stringify(info.active);

  return (
    <div className="card">
      <h2>{t('routingCard.title')}</h2>
      {info === null ? (
        <p className="state">{t('routingCard.loading')}</p>
      ) : (
        <>
          <p className="dim">
            {t('routingCard.activeDefault')}{' '}
            <span className="mono">{info.active.defaultModel ?? t('routingCard.none')}</span>
            {pending && <span className="warn"> · {t('routingCard.savedApplyAfterRestart')}</span>}
          </p>
          <div className="field">
            <label htmlFor="routing-default">{t('routingCard.defaultModel')}</label>
            <input
              id="routing-default"
              list="routing-models"
              placeholder={t('routingCard.defaultModelPlaceholder')}
              value={defaultModel}
              onChange={(e) => setDefaultModel(e.target.value)}
            />
            <datalist id="routing-models">
              {models.map((m) => (
                <option key={m.id} value={m.id} />
              ))}
            </datalist>
          </div>
          <div className="field">
            <label htmlFor="routing-routes">{t('routingCard.routesLabel')}</label>
            <textarea
              id="routing-routes"
              className="mono"
              rows={6}
              value={routes}
              onChange={(e) => setRoutes(e.target.value)}
            />
          </div>
          <button className="btn primary" onClick={() => void save()}>
            {t('routingCard.save')}
          </button>
        </>
      )}
      {message !== null && <p className={message.ok ? 'state' : 'state error'}>{message.text}</p>}
    </div>
  );
}
