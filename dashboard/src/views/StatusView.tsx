import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { StatusInfo } from '../api/types';
import { ResourcesCard } from './ResourcesCard';
import { ApprovalsCard, CostCard, DoctorCard, WorkItemsCard } from './StatusCards';
import type { ConnectionState } from '../hooks/useConnection';

/**
 * Status view (CC-002). Shows runtime status: working directory, provider
 * count, session/task counts, and active tasks. Every action shows its CLI
 * command (v3 rule 1).
 */
export function StatusView({ connection }: { connection: ConnectionState }) {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    let alive = true;
    setLoading(true);
    api
      .status()
      .then((s) => {
        if (alive) {
          setStatus(s);
          setError(null);
        }
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (alive) setLoading(false);
      });
    return () => {
      alive = false;
    };
  }, []);

  if (loading) return <p className="state">Loading status…</p>;
  if (error !== null) return <p className="state error">Failed to load status: {error}</p>;
  if (status === null) return null;

  return (
    <div>
      <ApprovalsCard connection={connection} />

      <div className="card">
        <h2>Runtime</h2>
        <div className="grid">
          <div className="stat">
            <div className="label">Providers</div>
            <div className="value">{status.providers.length}</div>
          </div>
          <div className="stat">
            <div className="label">Sessions</div>
            <div className="value">{status.sessions}</div>
          </div>
          <div className="stat">
            <div className="label">Tasks</div>
            <div className="value">{status.tasks}</div>
          </div>
          <div className="stat">
            <div className="label">Active tasks</div>
            <div className="value">{status.activeTasks}</div>
          </div>
        </div>
      </div>

      <WorkItemsCard />
      <ResourcesCard />
      <DoctorCard />
      <CostCard />

      <div className="card">
        <h2>Working directory</h2>
        <div className="mono">{status.cwd}</div>
      </div>

      <div className="card">
        <h2>Providers</h2>
        <div>
          {status.providers.length === 0 ? (
            <p className="state">No providers configured.</p>
          ) : (
            status.providers.map((p) => (
              <span key={p} className="badge on">
                {p}
              </span>
            ))
          )}
        </div>
      </div>

      <div className="cli-hint">
        <span className="prompt">$</span> uas status
      </div>
    </div>
  );
}
