import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ProjectInfo, SessionSummary } from '../api/types';
import { lockedProps } from '../components/gate';
import { Advanced } from '../components/Advanced';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

/**
 * Project view (CC-006, re-planned CC-025). The folder `uas serve` runs in, as
 * one line of facts; then its git worktrees and its sessions as rows. Deleting
 * a session takes two clicks (Delete, then Confirm delete). One server serves
 * one project; run `uas serve` in another folder for another project.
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
    <div className="stack">
      {error !== null && <p className="lead err">{error}</p>}

      {project === null ? (
        <p className="lead">{t('projectView.loading')}</p>
      ) : (
        <div className="facts">
          <span className="proj">{project.name}</span>
          <span>
            <span className="k">{t('projectView.branch')}</span>
            <span className={project.git === null ? 'v faint' : 'v'}>
              {project.git?.branch ?? t('projectView.notGit')}
            </span>
          </span>
          <span>
            <span className="k">{t('projectView.sessions')}</span>
            <span className="v">{project.sessions}</span>
          </span>
          <span>
            <span className="k">{t('projectView.tasks')}</span>
            <span className="v">{project.tasks}</span>
          </span>
          <span className="path" title={project.cwd}>
            <bdi>{project.cwd}</bdi>
          </span>
        </div>
      )}

      <section className="sec" aria-label={t('projectView.worktrees')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('projectView.worktrees')}</h2>
        </div>
        {project === null || project.git === null ? (
          <p className="line empty">{t('projectView.noWorktrees')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow wt-row grow-head" aria-hidden="true">
              <span>{t('projectView.colPath')}</span>
              <span>{t('projectView.colBranch')}</span>
              <span>HEAD</span>
            </div>
            {project.git.worktrees.map((w) => (
              <div className="grow wt-row" key={w.path}>
                <span className="mono ellipsis" title={w.path}>
                  <bdi>{w.path}</bdi>
                </span>
                <span className="mono ink2">{w.detached === true ? t('projectView.detached') : (w.branch ?? '—')}</span>
                <span className="mono faint">{w.head?.slice(0, 8) ?? '—'}</span>
              </div>
            ))}
          </div>
        )}
        <Advanced>
          <div className="sec-foot mono" dir="ltr">
            <span className="ok">$</span> git worktree list
          </div>
        </Advanced>
      </section>

      <section className="sec" aria-label={t('projectView.sessionsTitle')}>
        <div className="sec-head">
          <h2 className="sec-title">{t('projectView.sessionsTitle')}</h2>
          {sessions !== null && <span className="count">{sessions.length}</span>}
        </div>
        {sessions === null ? (
          <p className="line empty">{t('projectView.loading')}</p>
        ) : sessions.length === 0 ? (
          <p className="line empty">{t('projectView.noSessions')}</p>
        ) : (
          <div className="grid-table">
            <div className="grow ps-row grow-head" aria-hidden="true">
              <span>{t('projectView.colSession')}</span>
              <span>{t('projectView.colModel')}</span>
              <span>{t('projectView.colMessages')}</span>
              <span>{t('projectView.colUpdated')}</span>
              <span />
            </div>
            {sessions.map((s) => (
              <div className="grow ps-row" key={s.id} data-session={s.id}>
                <span className="mono">{s.id.slice(0, 8)}</span>
                <span className="mono ink2 ellipsis">{s.model ?? '—'}</span>
                <span className="mono dim">{s.messageCount}</span>
                <span className="mono dim">
                  <bdi>{new Date(s.updatedAt).toLocaleString()}</bdi>
                </span>
                <span className="row-actions">
                  {confirming === s.id ? (
                    <>
                      <button className="link-btn" onClick={() => setConfirming(null)}>
                        {t('projectView.cancel')}
                      </button>
                      <button className="row-btn err" {...locked} onClick={() => void remove(s.id)}>
                        {t('projectView.confirmDelete')}
                      </button>
                    </>
                  ) : (
                    <button className="link-btn" {...locked} onClick={() => setConfirming(s.id)}>
                      {t('projectView.delete')}
                    </button>
                  )}
                </span>
              </div>
            ))}
          </div>
        )}
      </section>
    </div>
  );
}
