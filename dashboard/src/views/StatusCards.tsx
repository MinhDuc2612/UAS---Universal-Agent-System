import { useCallback, useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ApprovalDecision, CostInfo, DoctorCheck, PendingApproval, WorkItem } from '../api/types';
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

/** Doctor card: the same checks as `uas doctor`. */
export function DoctorCard() {
  const { data, error } = useLoad(api.doctor);
  const t = useT();
  const checks: readonly DoctorCheck[] = data?.checks ?? [];
  const passed = checks.filter((c) => c.ok).length;
  return (
    <div className="card">
      <h2>{data !== null ? t('doctorCard.checksCount', { passed, total: checks.length }) : t('doctorCard.checks')}</h2>
      {error !== null ? (
        <p className="state error">{t('doctorCard.failed', { error })}</p>
      ) : data === null ? (
        <p className="state">{t('doctorCard.running')}</p>
      ) : (
        <ul className="mono">
          {checks.map((c) => (
            <li key={c.name} className={c.ok ? undefined : 'warn'}>
              {c.ok ? '✓' : '✗'} {c.name}: {c.detail}
            </li>
          ))}
        </ul>
      )}
      <div className="cli-hint">
        <span className="prompt">$</span> uas doctor
      </div>
    </div>
  );
}

const loadWork = () => api.workItems();
const DONE = new Set(['done', 'closed', 'cancelled']);

/**
 * Work items card (ECC control pane parity): the open items of `uas work`.
 * Hidden for a user who is not an admin (the list is shared by the server).
 */
export function WorkItemsCard() {
  const { data, error } = useLoad(loadWork);
  const t = useT();
  if (error?.startsWith('UAS API 403')) return null;
  const open: readonly WorkItem[] = (data?.workItems ?? []).filter((w) => !DONE.has(w.status));
  return (
    <div className="card">
      <h2>{data !== null ? t('workItemsCard.titleOpen', { count: open.length }) : t('workItemsCard.title')}</h2>
      {error !== null ? (
        <p className="state error">{t('workItemsCard.failed', { error })}</p>
      ) : data === null ? (
        <p className="state">{t('workItemsCard.loading')}</p>
      ) : open.length === 0 ? (
        <p className="state">{t('workItemsCard.none')}</p>
      ) : (
        <ul className="mono">
          {open.map((w) => (
            <li key={w.id}>
              {w.id} · {w.status} · {w.url !== undefined ? <a href={w.url}>{w.title}</a> : w.title}
              {w.owner !== undefined ? ` (${w.owner})` : ''}
            </li>
          ))}
        </ul>
      )}
      <div className="cli-hint">
        <span className="prompt">$</span> uas work list
      </div>
    </div>
  );
}

const usd = (n: number): string => `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;

/** Cost card: what the model calls used since `uas serve` started, against the policy limits. */
export function CostCard() {
  const { data, error } = useLoad(api.cost);
  const t = useT();
  return (
    <div className="card">
      <h2>{t('costCard.title')}</h2>
      {error !== null ? (
        <p className="state error">{t('costCard.failed', { error })}</p>
      ) : data === null ? (
        <p className="state">{t('costCard.loading')}</p>
      ) : (
        <CostStats cost={data} />
      )}
    </div>
  );
}

function CostStats({ cost }: { cost: CostInfo }) {
  const { used, limits } = cost;
  const t = useT();
  return (
    <div className="grid">
      <div className="stat">
        <div className="label">{t('costCard.spentSinceStart')}</div>
        <div className="value">{usd(used.costUsd)}</div>
        <div className="label">
          {limits.maxCostUsd !== undefined
            ? t('costCard.limit', { value: usd(limits.maxCostUsd) })
            : t('costCard.noLimit')}
        </div>
      </div>
      <div className="stat">
        <div className="label">{t('costCard.modelCalls')}</div>
        <div className="value">{used.calls}</div>
        <div className="label">
          {limits.maxCalls !== undefined
            ? t('costCard.limit', { value: String(limits.maxCalls) })
            : t('costCard.noLimit')}
        </div>
      </div>
      <div className="stat">
        <div className="label">{t('costCard.tokens')}</div>
        <div className="value">{used.totalTokens.toLocaleString()}</div>
        <div className="label">
          {t('costCard.tokenBreakdown', {
            input: used.inputTokens.toLocaleString(),
            output: used.outputTokens.toLocaleString(),
          })}
        </div>
      </div>
    </div>
  );
}
