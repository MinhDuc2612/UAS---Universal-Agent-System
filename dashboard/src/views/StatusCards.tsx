import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ApprovalDecision, PendingApproval, WorkItem } from '../api/types';
import { isLocked, lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { useT } from '../i18n';

/** Load once on mount; `null` while loading. */
function useLoad<T>(load: () => Promise<T>): { data: T | null; error: string | null } {
  const [data, setData] = useState<T | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    load()
      .then((d) => {
        if (alive) setData(d);
      })
      .catch((e: unknown) => {
        if (alive) setError(e instanceof Error ? e.message : String(e));
      });
    return () => {
      alive = false;
    };
  }, [load]);
  return { data, error };
}

/**
 * Blocked banner + approval gate (v3 design). Tool calls that need approval
 * wait in `uas serve`; the user sees what, why, and the impact, then picks
 * Approve / Deny / Stop task. Buttons lock while disconnected (rule 2).
 */
export function ApprovalsCard({ connection }: { connection: ConnectionState }) {
  const [items, setItems] = useState<readonly PendingApproval[]>([]);
  const t = useT();
  const load = useCallback(() => {
    api
      .approvals()
      .then((a) => setItems(a.approvals))
      .catch(() => {});
  }, []);

  useEffect(() => {
    load();
    if (connection !== 'connected') return;
    const timer = setInterval(load, 2000);
    return () => clearInterval(timer);
  }, [connection, load]);

  if (items.length === 0) return null;

  const act = async (id: string, decision: ApprovalDecision): Promise<void> => {
    if (isLocked(connection)) return;
    await api.decide(id, decision).catch(() => {});
    load();
  };

  return (
    <section className="card" aria-label={t('approvalsCard.aria')}>
      <h2 className="warn">{t('approvalsCard.heading', { count: items.length })}</h2>
      {items.map((a) => (
        <div key={a.id} className="gate">
          <div className="gate-grid">
            <span className="label">{t('approvalsCard.action')}</span>
            <span className="mono">
              {a.kind} {a.action ?? ''}
            </span>
            <span className="label">{t('approvalsCard.target')}</span>
            <span className="mono">{a.target}</span>
            <span className="label">{t('approvalsCard.why')}</span>
            <span>{a.reason}</span>
            <span className="label">{t('approvalsCard.impact')}</span>
            <span>{a.impact}</span>
          </div>
          <div className="gate-actions">
            <button className="btn primary" {...lockedProps(connection, t)} onClick={() => void act(a.id, 'approve')}>
              {t('approvalsCard.approveOnce')}
            </button>
            <button className="btn" {...lockedProps(connection, t)} onClick={() => void act(a.id, 'deny')}>
              {t('approvalsCard.deny')}
            </button>
            <button className="btn" {...lockedProps(connection, t)} onClick={() => void act(a.id, 'stop')}>
              {t('approvalsCard.stopTask')}
            </button>
          </div>
        </div>
      ))}
      <p className="state">{t('approvalsCard.note')}</p>
    </section>
  );
}

const loadWork = () => api.workItems();
const DONE = new Set(['done', 'closed', 'cancelled']);

/**
 * Work items (ECC control pane parity): the open items of `uas work`, as a
 * section under Resources. Shown only when an item is open (the v3 Status page
 * has no empty slot for it); hidden for a user who is not an admin.
 */
export function WorkItemsCard() {
  const { data, error } = useLoad(loadWork);
  const t = useT();
  if (error?.startsWith('UAS API 403')) return null;
  const open: readonly WorkItem[] = (data?.workItems ?? []).filter((w) => !DONE.has(w.status));
  if (error === null && open.length === 0) return null;
  return (
    <section className="sec">
      <div className="sec-head">
        <h2 className="sec-title">
          {error === null ? t('workItemsCard.titleOpen', { count: open.length }) : t('workItemsCard.title')}
        </h2>
        <span className="mono faint">uas work list</span>
      </div>
      {error !== null ? (
        <p className="line empty error">{t('workItemsCard.failed', { error })}</p>
      ) : (
        open.map((w) => (
          <div key={w.id} className="line work-row">
            <span className="mono faint">{w.id}</span>
            <span className="mono dim">{w.status}</span>
            <span className="ellipsis">
              {w.url !== undefined ? <a href={w.url}>{w.title}</a> : w.title}
              {w.owner !== undefined ? ` (${w.owner})` : ''}
            </span>
          </div>
        ))
      )}
    </section>
  );
}
