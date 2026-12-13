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
export function RoutingCard(props: { models: readonly ModelInfo[]; info: RoutingInfo | null; onSaved: () => void }) {
  const { models, info } = props;
  const [defaultModel, setDefaultModel] = useState('');
  const [routes, setRoutes] = useState('[]');
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null);
  const t = useT();

  // The page loads the routing (Set active changes it too); the form follows each new copy.
  useEffect(() => {
    if (info === null) return;
    setDefaultModel(info.saved.defaultModel ?? '');
    setRoutes(JSON.stringify(info.saved.routes, null, 2));
  }, [info]);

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
      props.onSaved();
    } catch (e) {
      setMessage({ ok: false, text: errText(e) });
    }
  }

  const pending = info !== null && JSON.stringify(info.saved) !== JSON.stringify(info.active);

  return (
    <section className="sec">
      <div className="sec-head">
        <h2 className="sec-title">{t('routingCard.title')}</h2>
      </div>
      {info === null ? (
        <p className="line empty">{t('routingCard.loading')}</p>
      ) : (
        <div className="editor">
          <p className="dim small">
            {t('routingCard.activeDefault')}{' '}
            <span className="mono">{info.active.defaultModel ?? t('routingCard.none')}</span>
            {pending && <span className="warn"> · {t('routingCard.savedApplyAfterRestart')}</span>}
          </p>
          <div className="field">
            <label htmlFor="routing-default">{t('routingCard.defaultModel')}</label>
            <input
              id="routing-default"
              dir="ltr"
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
              dir="ltr"
              className="mono"
              rows={6}
              value={routes}
              onChange={(e) => setRoutes(e.target.value)}
            />
          </div>
          <div className="actions">
            <button className="btn primary" onClick={() => void save()}>
              {t('routingCard.save')}
            </button>
            {message !== null && <span className={message.ok ? 'ok small' : 'err small'}>{message.text}</span>}
          </div>
        </div>
      )}
    </section>
  );
}
