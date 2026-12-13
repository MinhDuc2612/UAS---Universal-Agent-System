import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ModelCapabilities, ModelInfo, ProviderDetail } from '../api/types';
import { useT, type MessageKey } from '../i18n';
import { RoutingCard } from './RoutingCard';

const CAP_LABELS: Array<{ key: keyof ModelCapabilities; label: MessageKey }> = [
  { key: 'toolCalling', label: 'modelsView.capTools' },
  { key: 'streaming', label: 'modelsView.capStream' },
  { key: 'multimodal', label: 'modelsView.capMultimodal' },
  { key: 'structuredOutput', label: 'modelsView.capStructured' },
];

/**
 * Models view (CC-002). Lists models across providers with their detected
 * capabilities (IN-008) and context windows. Capability detection is
 * conservative — a missing badge means "not confirmed", not "unsupported".
 */
export function ModelsView() {
  const [models, setModels] = useState<readonly ModelInfo[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<readonly ProviderDetail[]>([]);
  const t = useT();

  useEffect(() => {
    let alive = true;
    api
      .providers()
      .then((p) => {
        if (alive) setProviders(p.details);
      })
      .catch(() => {});
    api
      .models()
      .then((m) => {
        if (alive) {
          setModels(m.models);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, []);

  const providersCard = providers.length > 0 && (
    <div className="card">
      <h2>{t('modelsView.providers')}</h2>
      <table className="table">
        <thead>
          <tr>
            <th>{t('modelsView.colProvider')}</th>
            <th>{t('modelsView.colWhere')}</th>
            <th>{t('modelsView.colKey')}</th>
            <th>{t('modelsView.colState')}</th>
          </tr>
        </thead>
        <tbody>
          {providers.map((p) => (
            <tr key={p.id}>
              <td>
                {p.id}
                {p.endpoint !== undefined && (
                  <div className="mono" style={{ color: 'var(--dim)' }}>
                    {p.endpoint}
                  </div>
                )}
              </td>
              <td>{p.remote ? t('modelsView.remote') : t('modelsView.thisMachine')}</td>
              <td>{p.auth}</td>
              <td className={p.reachable === false ? 'warn' : undefined}>
                {p.reachable === undefined
                  ? '—'
                  : p.reachable
                    ? t('modelsView.reachable')
                    : t('modelsView.notReachable')}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (error !== null) return <p className="state error">{t('modelsView.failed', { error })}</p>;
  if (models === null) return <p className="state">{t('modelsView.loading')}</p>;
  if (models.length === 0) {
    return (
      <div>
        {providersCard}
        <p className="state">{t('modelsView.noModels')}</p>
        <RoutingCard models={[]} />
      </div>
    );
  }

  return (
    <div>
      {providersCard}
      <div className="card">
        <h2>{t('modelsView.title', { count: models.length })}</h2>
        <table className="table">
          <thead>
            <tr>
              <th>{t('modelsView.colModel')}</th>
              <th>{t('modelsView.colProvider')}</th>
              <th>{t('modelsView.colCapabilities')}</th>
              <th>{t('modelsView.colContext')}</th>
            </tr>
          </thead>
          <tbody>
            {models.map((m) => (
              <tr key={m.id}>
                <td>
                  {m.name}
                  <div className="mono" style={{ color: 'var(--dim)' }}>
                    {m.id}
                  </div>
                </td>
                <td>{providerOf(m.id)}</td>
                <td>
                  {CAP_LABELS.map(({ key, label }) => (
                    <span key={key} className={`badge ${m.capabilities[key] ? 'on' : 'off'}`}>
                      {t(label)}
                    </span>
                  ))}
                </td>
                <td className="mono">{m.maxContextTokens ? `${m.maxContextTokens.toLocaleString()} tok` : '—'}</td>
              </tr>
            ))}
          </tbody>
        </table>
        <div className="cli-hint">
          <span className="prompt">$</span> uas status
        </div>
      </div>
      <RoutingCard models={models ?? []} />
    </div>
  );
}

/** Provider id is the part of a provider-scoped model id before the first `:`. */
function providerOf(modelId: string): string {
  const idx = modelId.indexOf(':');
  return idx === -1 ? modelId : modelId.slice(0, idx);
}
