import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { PermissionsInfo } from '../api/types';
import { errText } from '../hooks/usePoll';

/**
 * Permissions view. Read-only: the policy layers every tool call goes through
 * (most restrictive wins), resource limits, and the files and operations that
 * always need approval. Edit `~/.uas/policy.json` or `<project>/.uas/policy.json`
 * to change them; a project file can only tighten.
 */
export function PermissionsView() {
  const [info, setInfo] = useState<PermissionsInfo | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    api
      .permissions()
      .then(setInfo)
      .catch((e: unknown) => setError(errText(e)));
  }, []);

  if (error !== null) return <p className="state error">{error}</p>;
  if (info === null) return <p className="state">Loading…</p>;

  const limits = Object.entries(info.resourceLimits).filter(([, v]) => v !== undefined);

  return (
    <div>
      <div className="card">
        <h2>Permission rules (by layer)</h2>
        <table className="table">
          <thead>
            <tr>
              <th>Layer</th>
              <th>Rule</th>
              <th>Effect</th>
              <th>Kind</th>
              <th>Match</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {info.layers.flatMap((layer) =>
              layer.rules.map((r) => (
                <tr key={`${layer.name}/${r.name}`}>
                  <td>{layer.name}</td>
                  <td className="mono">{r.name}</td>
                  <td>
                    <span className={`badge ${r.effect === 'allow' ? 'on' : 'err'}`}>
                      {r.effect}
                      {r.requiresApproval === true ? ' + approval' : ''}
                    </span>
                  </td>
                  <td>{r.kind}</td>
                  <td className="mono">{r.match ?? 'all'}</td>
                  <td>{r.actions?.join(', ') ?? 'all'}</td>
                </tr>
              ))
            )}
          </tbody>
        </table>
        <div className="cli-hint">
          <span className="prompt">$</span> edit ~/.uas/policy.json
        </div>
      </div>

      <div className="card">
        <h2>Resource limits</h2>
        {limits.length === 0 ? (
          <p className="state">No limits set.</p>
        ) : (
          <div className="grid">
            {limits.map(([k, v]) => (
              <div className="stat" key={k}>
                <div className="label">{k}</div>
                <div className="value">{String(v)}</div>
              </div>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <h2>Always need approval</h2>
        <p className="dim">Protected files</p>
        <div>
          {info.protectedConfigs.map((p) => (
            <span key={p} className="badge mono">
              {p}
            </span>
          ))}
        </div>
        <p className="dim">Gated operations</p>
        <div>
          {info.gatedOps.map((g) => (
            <span key={g} className="badge mono">
              {g}
            </span>
          ))}
        </div>
      </div>
    </div>
  );
}
