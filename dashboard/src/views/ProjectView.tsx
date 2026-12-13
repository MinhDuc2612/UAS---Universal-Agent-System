import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ProjectInfo, SessionSummary } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

/**
 * Project view (CC-006). The project `uas serve` runs in: its git branch and
 * worktrees, and its sessions, which can be deleted (two clicks: Delete, then
 * Confirm). One server serves one project; run `uas serve` in another folder
 * for another project.
 */
export function ProjectView({ connection }: { connection: ConnectionState }) {
  const [project, setProject] = useState<ProjectInfo | null>(null);
  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const t = useT();
  const locked = lockedProps(connection, t);

  const load = (): void => {
    api
      .project()
      .then(setProject)
      .catch((e: unknown) => setError(errText(e)));
    api
      .sessions()
      .then((s) => setSessions(s.sessions))
      .catch((e: unknown) => setError(errText(e)));
  };
  useEffect(load, []);

  async function remove(id: string): Promise<void> {
    setConfirming(null);
    try {
      await api.deleteSession(id);
    } catch (e) {
      setError(errText(e));
    }
    load();
  }

  return (
    <div>
      {error !== null && <p className="state error">{error}</p>}
      <div className="card">
        <h2>{t('projectView.title')}</h2>
        {project === null ? (
          <p className="state">{t('projectView.loading')}</p>
        ) : (
          <div className="grid">
            <div className="stat">
              <div className="label">{t('projectView.name')}</div>
              <div className="value">{project.name}</div>
            </div>
            <div className="stat">
              <div className="label">{t('projectView.branch')}</div>
              <div className="value mono">{project.git?.branch ?? t('projectView.notGit')}</div>
            </div>
            <div className="stat">
              <div className="label">{t('projectView.sessions')}</div>
              <div className="value">{project.sessions}</div>
            </div>
            <div className="stat">
              <div className="label">{t('projectView.tasks')}</div>
              <div className="value">{project.tasks}</div>
            </div>
          </div>
        )}
        {project !== null && (
          <div className="mono dim">
            <bdi>{project.cwd}</bdi>
          </div>
        )}
      </div>

      <div className="card">
        <h2>{t('projectView.worktrees')}</h2>
        {project === null || project.git === null ? (
          <p className="state">{t('projectView.noWorktrees')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('projectView.colPath')}</th>
                <th>{t('projectView.colBranch')}</th>
                <th>HEAD</th>
              </tr>
            </thead>
            <tbody>
              {project.git.worktrees.map((w) => (
                <tr key={w.path}>
                  <td className="mono">
                    <bdi>{w.path}</bdi>
                  </td>
                  <td>{w.detached === true ? t('projectView.detached') : (w.branch ?? '—')}</td>
                  <td className="mono">{w.head?.slice(0, 8) ?? '—'}</td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        <div className="cli-hint">
          <span className="prompt">$</span> git worktree list
        </div>
      </div>

      <div className="card">
        <h2>{t('projectView.sessionsTitle')}</h2>
        {sessions === null ? (
          <p className="state">{t('projectView.loading')}</p>
        ) : sessions.length === 0 ? (
          <p className="state">{t('projectView.noSessions')}</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>{t('projectView.colSession')}</th>
                <th>{t('projectView.colModel')}</th>
                <th>{t('projectView.colMessages')}</th>
                <th>{t('projectView.colUpdated')}</th>
                <th>
                  <span className="sr-only">{t('projectView.colActions')}</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {sessions.map((s) => (
                <tr key={s.id}>
                  <td className="mono">{s.id.slice(0, 8)}</td>
                  <td className="mono">{s.model ?? '—'}</td>
                  <td>{s.messageCount}</td>
                  <td className="mono">{new Date(s.updatedAt).toLocaleString()}</td>
                  <td>
                    {confirming === s.id ? (
                      <span className="row">
                        <button className="btn danger" {...locked} onClick={() => void remove(s.id)}>
                          {t('projectView.confirmDelete')}
                        </button>
                        <button className="btn" onClick={() => setConfirming(null)}>
                          {t('projectView.cancel')}
                        </button>
                      </span>
                    ) : (
                      <button className="btn" {...locked} onClick={() => setConfirming(s.id)}>
                        {t('projectView.delete')}
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
