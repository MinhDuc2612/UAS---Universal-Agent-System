import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { StatusInfo } from '../api/types';
import { ResourcesCard } from './ResourcesCard';
import { ApprovalsCard, CostCard, DoctorCard, WorkItemsCard } from './StatusCards';
import type { ConnectionState } from '../hooks/useConnection';
import { useT } from '../i18n';

/**
 * Status view (CC-002). Shows runtime status: working directory, provider
 * count, session/task counts, and active tasks. Every action shows its CLI
 * command (v3 rule 1).
 */
export function StatusView({ connection }: { connection: ConnectionState }) {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const t = useT();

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

  if (loading) return <p className="state">{t('statusView.loading')}</p>;
  if (error !== null) return <p className="state error">{t('statusView.failed', { error })}</p>;
  if (status === null) return null;

  return (
    <div>
      <ApprovalsCard connection={connection} />

      <div className="card">
        <h2>{t('statusView.runtime')}</h2>
        <div className="grid">
          <div className="stat">
            <div className="label">{t('statusView.providers')}</div>
            <div className="value">{status.providers.length}</div>
          </div>
          <div className="stat">
            <div className="label">{t('statusView.sessions')}</div>
            <div className="value">{status.sessions}</div>
          </div>
          <div className="stat">
            <div className="label">{t('statusView.tasks')}</div>
            <div className="value">{status.tasks}</div>
          </div>
          <div className="stat">
            <div className="label">{t('statusView.activeTasks')}</div>
            <div className="value">{status.activeTasks}</div>
          </div>
        </div>
      </div>

      <WorkItemsCard />
      <ResourcesCard />
      <DoctorCard />
      <CostCard />

      <div className="card">
        <h2>{t('statusView.cwd')}</h2>
        <div className="mono">{status.cwd}</div>
      </div>

      <div className="card">
        <h2>{t('statusView.providers')}</h2>
        <div>
          {status.providers.length === 0 ? (
            <p className="state">{t('statusView.noProviders')}</p>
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
