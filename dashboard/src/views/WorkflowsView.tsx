import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AgentDefinition, Workflow, WorkflowStageInput } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText, usePoll } from '../hooks/usePoll';
import { useT } from '../i18n';
import { StateBadge } from './MonitorView';

/** A stage being edited: fan-out tasks are one per line. */
type Draft = { kind: 'fanOut'; tasks: string } | { kind: 'gate'; name: string };

const LIVE_MS = 2000;

/** Draft stages → API stages; an empty fan-out or gate name is dropped. */
export function toStages(drafts: readonly Draft[]): WorkflowStageInput[] {
  return drafts.flatMap<WorkflowStageInput>((d) => {
    if (d.kind === 'gate') return d.name.trim() === '' ? [] : [{ kind: 'gate', name: d.name.trim() }];
    const tasks = d.tasks
      .split('\n')
      .map((t) => t.trim())
      .filter((t) => t !== '');
    return tasks.length === 0 ? [] : [{ kind: 'fanOut', tasks }];
  });
}

/**
 * Workflows view (CC-007). Build a pipeline of fan-out stages (tasks run in
 * parallel) and gates (pause for approval), start it, and watch it live. The
 * side panel shows the selected run's stages and results, with Approve /
 * Reject for a waiting gate and Stop. Actions lock while disconnected.
 */
export function WorkflowsView({ connection }: { connection: ConnectionState }) {
  const [workflows, setWorkflows] = useState<readonly Workflow[] | null>(null);
  const [agents, setAgents] = useState<readonly AgentDefinition[]>([]);
  const [selected, setSelected] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [agent, setAgent] = useState('');
  const [drafts, setDrafts] = useState<Draft[]>([{ kind: 'fanOut', tasks: '' }]);
  const t = useT();
  const locked = lockedProps(connection, t);

  const refresh = (): void => {
    api
      .workflows()
      .then((w) => setWorkflows(w.workflows))
      .catch((e: unknown) => setError(errText(e)));
  };
  const live = workflows === null || workflows.some((w) => w.status === 'running' || w.status === 'waiting');
  usePoll(refresh, LIVE_MS, live);

  useEffect(() => {
    api
      .agents()
      .then((a) => setAgents(a.agents))
      .catch(() => {});
  }, []);

  const stages = toStages(drafts);
  const current = workflows?.find((w) => w.id === selected);

  async function act(fn: () => Promise<unknown>): Promise<void> {
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError(errText(e));
    }
    refresh();
  }

  async function start(): Promise<void> {
    await act(async () => {
      const { workflow } = await api.startWorkflow({
        name: name.trim(),
        stages,
        ...(agent !== '' ? { agent } : {}),
      });
      setSelected(workflow.id);
      setName('');
      setDrafts([{ kind: 'fanOut', tasks: '' }]);
    });
  }

  const setDraft = (i: number, d: Draft): void => setDrafts(drafts.map((x, j) => (j === i ? d : x)));

  return (
    <>
      <div>
        <div className="card">
          <h2>{t('workflowsView.newTitle')}</h2>
          <div className="field">
            <label htmlFor="wf-name">{t('workflowsView.name')}</label>
            <input
              id="wf-name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder="plan-review-build"
            />
          </div>
          <div className="field">
            <label htmlFor="wf-agent">{t('workflowsView.agent')}</label>
            <select id="wf-agent" value={agent} onChange={(e) => setAgent(e.target.value)}>
              <option value="">{t('workflowsView.defaultAgent')}</option>
              {agents.map((a) => (
                <option key={a.id} value={a.id}>
                  {a.name}
                </option>
              ))}
            </select>
          </div>
          {drafts.map((d, i) => (
            <div className="field" key={i}>
              <label htmlFor={`wf-stage-${i}`}>
                {d.kind === 'fanOut'
                  ? t('workflowsView.stageTasks', { n: i + 1 })
                  : t('workflowsView.stageGate', { n: i + 1 })}
              </label>
              {d.kind === 'fanOut' ? (
                <textarea
                  id={`wf-stage-${i}`}
                  rows={3}
                  value={d.tasks}
                  onChange={(e) => setDraft(i, { kind: 'fanOut', tasks: e.target.value })}
                />
              ) : (
                <input
                  id={`wf-stage-${i}`}
                  value={d.name}
                  onChange={(e) => setDraft(i, { kind: 'gate', name: e.target.value })}
                />
              )}
              {drafts.length > 1 && (
                <button className="btn" onClick={() => setDrafts(drafts.filter((_, j) => j !== i))}>
                  {t('workflowsView.removeStage', { n: i + 1 })}
                </button>
              )}
            </div>
          ))}
          <div className="row">
            <button className="btn" onClick={() => setDrafts([...drafts, { kind: 'fanOut', tasks: '' }])}>
              {t('workflowsView.addTasks')}
            </button>
            <button className="btn" onClick={() => setDrafts([...drafts, { kind: 'gate', name: 'review' }])}>
              {t('workflowsView.addGate')}
            </button>
            <button
              className="btn primary"
              onClick={() => void start()}
              {...locked}
              disabled={locked.disabled || name.trim() === '' || stages.length === 0}
            >
              {t('workflowsView.start')}
            </button>
          </div>
          {error !== null && <p className="state error">{error}</p>}
        </div>

        <div className="card">
          <h2>{t('workflowsView.listTitle')}</h2>
          {workflows === null ? (
            <p className="state">{t('workflowsView.loading')}</p>
          ) : workflows.length === 0 ? (
            <p className="state">{t('workflowsView.none')}</p>
          ) : (
            <table className="table">
              <thead>
                <tr>
                  <th>{t('workflowsView.colName')}</th>
                  <th>{t('workflowsView.colStatus')}</th>
                  <th>{t('workflowsView.colStages')}</th>
                  <th>{t('workflowsView.colStarted')}</th>
                </tr>
              </thead>
              <tbody>
                {workflows.map((w) => (
                  <tr
                    key={w.id}
                    className="clickable"
                    aria-selected={selected === w.id}
                    tabIndex={0}
                    onClick={() => setSelected(w.id)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setSelected(w.id);
                    }}
                  >
                    <td>{w.name}</td>
                    <td>
                      <StateBadge state={w.status} />
                    </td>
                    <td>{w.stages.length}</td>
                    <td className="mono">{new Date(w.createdAt).toLocaleTimeString()}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      </div>

      <aside className="panel" aria-label={t('workflowsView.detail')}>
        <h2>{t('workflowsView.panelTitle')}</h2>
        {selected !== null && (
          <button className="panel-close" aria-label={t('panel.close')} onClick={() => setSelected(null)}>
            ×
          </button>
        )}
        {current === undefined ? (
          <p className="empty">{t('workflowsView.select')}</p>
        ) : (
          <div>
            <p>
              <strong>{current.name}</strong> <StateBadge state={current.status} />
            </p>
            {current.error !== undefined && <p className="state error">{current.error}</p>}
            <ol className="timeline">
              {current.stages.map((s) => (
                <li key={s.id}>
                  <strong>{s.kind === 'fanOut' ? t('workflowsView.kindTasks') : t('workflowsView.kindGate')}</strong>{' '}
                  {s.label} <StateBadge state={s.state} />
                  {s.results?.map((r, i) => (
                    <div key={i} className="msg">
                      <div className="role">{r.task}</div>
                      <div className={r.ok ? 'body' : 'body risk'}>
                        {r.ok ? r.output : (r.error ?? t('workflowsView.failed'))}
                      </div>
                    </div>
                  ))}
                </li>
              ))}
            </ol>
            {current.gate !== undefined && (
              <div className="gate" role="group" aria-label={t('workflowsView.gateDecision')}>
                <div>{t('workflowsView.gateWaiting', { name: current.gate.name })}</div>
                <pre className="out">{current.gate.proposal}</pre>
                <div className="gate-actions">
                  <button
                    className="btn primary"
                    {...locked}
                    onClick={() => void act(() => api.decideGate(current.id, 'approve'))}
                  >
                    {t('workflowsView.approve')}
                  </button>
                  <button
                    className="btn"
                    {...locked}
                    onClick={() => void act(() => api.decideGate(current.id, 'reject'))}
                  >
                    {t('workflowsView.reject')}
                  </button>
                </div>
              </div>
            )}
            {(current.status === 'running' || current.status === 'waiting') && (
              <div className="gate-actions">
                <button className="btn" {...locked} onClick={() => void act(() => api.stopWorkflow(current.id))}>
                  {t('workflowsView.stop')}
                </button>
              </div>
            )}
          </div>
        )}
      </aside>
    </>
  );
}
