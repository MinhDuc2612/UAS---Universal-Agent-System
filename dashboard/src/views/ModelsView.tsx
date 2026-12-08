import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ModelCapabilities, ModelInfo, ProviderDetail } from '../api/types';
import { RoutingCard } from './RoutingCard';

const CAP_LABELS: Array<{ key: keyof ModelCapabilities; label: string }> = [
  { key: 'toolCalling', label: 'tools' },
  { key: 'streaming', label: 'stream' },
  { key: 'multimodal', label: 'multimodal' },
  { key: 'structuredOutput', label: 'structured' },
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
      <h2>Providers</h2>
      <table className="table">
        <thead>
          <tr>
            <th>Provider</th>
            <th>Where</th>
            <th>Key</th>
            <th>State</th>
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
              <td>{p.remote ? 'remote' : 'this machine'}</td>
              <td>{p.auth}</td>
              <td className={p.reachable === false ? 'warn' : undefined}>
                {p.reachable === undefined ? '—' : p.reachable ? '● reachable' : '◌ not reachable (stale)'}
              </td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  );

  if (error !== null) return <p className="state error">Failed to load models: {error}</p>;
  if (models === null) return <p className="state">Loading models…</p>;
  if (models.length === 0) {
    return (
      <div>
        {providersCard}
        <p className="state">
          No models found. Start Ollama, or set a provider key (ANTHROPIC_API_KEY / OPENAI_API_KEY).
        </p>
        <RoutingCard models={[]} />
      </div>
    );
  }

  return (
    <div>
      {providersCard}
      <div className="card">
        <h2>Models ({models.length})</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Model</th>
              <th>Provider</th>
              <th>Capabilities</th>
              <th>Context</th>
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
                      {label}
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
