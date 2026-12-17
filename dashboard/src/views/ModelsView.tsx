import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type {
  HardwareInfo,
  ModelCapabilities,
  ModelInfo,
  ModelPrice,
  ProviderDetail,
  ProviderSaveResult,
  RoutingInfo,
} from '../api/types';
import { lockedProps } from '../components/gate';
import { modelProvider, providerLabel } from '../components/status';
import { Advanced } from '../components/Advanced';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT, type MessageKey } from '../i18n';
import { RoutingCard } from './RoutingCard';
import { AddModelPanel } from './AddModelPanel';

const CAP_LABELS: Array<{ key: keyof ModelCapabilities; label: MessageKey }> = [
  { key: 'toolCalling', label: 'modelsView.capTools' },
  { key: 'streaming', label: 'modelsView.capStream' },
  { key: 'multimodal', label: 'modelsView.capMultimodal' },
  { key: 'structuredOutput', label: 'modelsView.capStructured' },
];

/** A context size as the v3 design writes it: 32768 → "32k", 200000 → "200k", 1048576 → "1M". */
export function ctxLabel(tokens: number): string {
  const base = tokens % 1024 === 0 ? 1024 : 1000;
  if (tokens >= base * base) return `${+(tokens / (base * base)).toFixed(1)}M`;
  return `${Math.round(tokens / base)}k`;
}

/** GB with one decimal, for a model's VRAM. */
const gb = (bytes: number): string => `${(bytes / 1024 ** 3).toFixed(1)} GB`;

interface Props {
  connection: ConnectionState;
  /** Shows a toast. */
  onDone: (message: string) => void;
}

/**
 * Models view (v3, CC-023). One section per provider (where it runs, key,
 * reachable or stale), its models with the detected capabilities, context size,
 * price from the config's price table, and Set active (saves the default model;
 * the server uses it after a restart). Capability detection is conservative: a
 * missing chip means "not confirmed", not "unsupported". Model routes below.
 */
export function ModelsView({ connection, onDone }: Props) {
  const [models, setModels] = useState<readonly ModelInfo[] | null>(null);
  const [prices, setPrices] = useState<Readonly<Record<string, ModelPrice>>>({});
  const [error, setError] = useState<string | null>(null);
  const [providers, setProviders] = useState<readonly ProviderDetail[]>([]);
  const [providersReady, setProvidersReady] = useState(false);
  const [routing, setRouting] = useState<RoutingInfo | null>(null);
  const [hardware, setHardware] = useState<HardwareInfo | null>(null);
  const [adding, setAdding] = useState(false);
  const [reload, setReload] = useState(0);
  const t = useT();
  const locked = lockedProps(connection, t);

  const loadRouting = (): void => {
    api
      .routing()
      .then(setRouting)
      .catch(() => {});
  };

  useEffect(() => {
    let alive = true;
    setProvidersReady(false);
    api
      .providers()
      .then((p) => {
        if (!alive) return;
        setProviders(p.details);
        setProvidersReady(true);
      })
      .catch(() => alive && setProvidersReady(true));
    api
      .hardware()
      .then((h) => alive && setHardware(h))
      .catch(() => {});
    api
      .models()
      .then((m) => {
        if (!alive) return;
        setModels(m.models);
        setPrices(m.prices ?? {});
        setError(null);
      })
      .catch((e: unknown) => alive && setError(errText(e)));
    loadRouting();
    return () => {
      alive = false;
    };
  }, [reload]);

  async function setActive(id: string) {
    try {
      await api.saveRouting({ defaultModel: id });
      onDone(t('modelsView.savedDefault', { id }));
      loadRouting();
    } catch (e) {
      onDone(t('toast.failed', { error: errText(e) }));
    }
  }

  function added(result: ProviderSaveResult): void {
    setAdding(false);
    setReload((n) => n + 1);
    loadRouting();
    onDone(t('addModel.added', { count: result.models.length, provider: providerLabel(result.providerId) }));
  }

  if (error !== null) return <p className="line error">{t('modelsView.failed', { error })}</p>;
  if (models === null) return <p className="line empty">{t('modelsView.loading')}</p>;

  const active = routing?.active.defaultModel;
  const saved = routing?.saved.defaultModel;
  const providerOf = (m: ModelInfo): string | undefined => modelProvider(m, providers);
  const known = new Set(providers.map((p) => p.id));
  const others = models.filter((m) => !known.has(providerOf(m) ?? ''));
  const loaded = new Map((hardware?.loadedModels ?? []).map((l) => [l.name, l.vramBytes]));

  const cost = (m: ModelInfo, remote: boolean | undefined): string => {
    const p = prices[m.id];
    if (p !== undefined) {
      return t('modelsView.price', { input: p.inputPerMTokens, output: p.outputPerMTokens });
    }
    const vram = loaded.get(m.id);
    if (remote === false)
      return vram !== undefined ? t('modelsView.freeLoaded', { size: gb(vram) }) : t('modelsView.free');
    return t('modelsView.noPrice');
  };

  const row = (m: ModelInfo, remote: boolean | undefined) => {
    const isActive = m.id === active;
    const pending = !isActive && m.id === saved;
    return (
      <div key={m.id} className="grow model-row">
        <span className="mono name ellipsis" title={m.name}>
          {m.id}
        </span>
        <span className="chips">
          {CAP_LABELS.filter(({ key }) => m.capabilities[key]).map(({ key, label }) => (
            <span key={key} className="chip">
              {t(label)}
            </span>
          ))}
        </span>
        <span className="mono dim">{m.maxContextTokens ? ctxLabel(m.maxContextTokens) : '—'}</span>
        <span className="dim small">{cost(m, remote)}</span>
        <button
          className={`row-btn ${isActive ? 'on' : ''}`}
          {...(isActive ? {} : locked)}
          aria-pressed={isActive}
          aria-label={`${t('modelsView.setActive')} ${m.id}`}
          onClick={() => !isActive && void setActive(m.id)}
        >
          {isActive ? t('modelsView.active') : pending ? t('modelsView.afterRestart') : t('modelsView.setActive')}
        </button>
      </div>
    );
  };

  return (
    <>
      <div className="status">
        <p className="lead">
          {active !== undefined ? (
            <>
              {t('modelsView.newSessionsUse')}{' '}
              <span className="mono acc" dir="ltr">
                {active}
              </span>
              .{' '}
            </>
          ) : (
            <>{t('modelsView.noDefault')} </>
          )}
          {saved !== active && saved !== undefined && (
            <span className="warn">{t('modelsView.pendingDefault', { id: saved })} </span>
          )}
          {t('modelsView.detected')}
        </p>
        <div className="actions">
          <button
            className="link-btn acc push"
            {...locked}
            disabled={locked.disabled || !providersReady}
            onClick={() => setAdding(true)}
          >
            {t('addModel.button')}
          </button>
        </div>

        {models.length === 0 && <p className="line empty">{t('modelsView.noModels')}</p>}

        {providers.map((p) => {
          const mine = models.filter((m) => providerOf(m) === p.id);
          return (
            <section key={p.id} className="sec" aria-label={p.name ?? providerLabel(p.id)}>
              <div className="sec-head prov-head">
                <b className="prov-name">{p.name ?? providerLabel(p.id)}</b>
                <span className="dim small">{p.remote ? t('modelsView.remote') : t('modelsView.thisMachine')}</span>
                {p.endpoint !== undefined && (
                  <span className="mono faint ellipsis" dir="ltr">
                    {p.endpoint}
                  </span>
                )}
                <span className="prov-meta">
                  <span className="mono dim" dir="auto">
                    {p.auth}
                  </span>
                  {p.reachable !== undefined && (
                    <span className={p.reachable ? 'ok' : 'st-stale'}>
                      {p.reachable ? t('modelsView.reachable') : t('modelsView.notReachable')}
                    </span>
                  )}
                </span>
              </div>
              <div className="grid-table">
                {mine.length === 0 && <p className="line empty">{t('modelsView.noProviderModels')}</p>}
                {mine.map((m) => row(m, p.remote))}
              </div>
            </section>
          );
        })}

        {others.length > 0 && (
          <section className="sec">
            <div className="sec-head prov-head">
              <b className="prov-name">{t('modelsView.otherModels')}</b>
            </div>
            <div className="grid-table">{others.map((m) => row(m, undefined))}</div>
          </section>
        )}

        <Advanced>
          <RoutingCard models={models} info={routing} onSaved={loadRouting} />
        </Advanced>
      </div>
      <aside className="panel" aria-label={t('addModel.title')}>
        {adding ? (
          <AddModelPanel providers={providers} onClose={() => setAdding(false)} onSaved={added} />
        ) : (
          <p className="empty">{t('addModel.empty')}</p>
        )}
      </aside>
    </>
  );
}
