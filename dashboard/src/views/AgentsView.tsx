import { useEffect, useRef, useState } from 'react';
import { flushSync } from 'react-dom';
import { api } from '../api/client';
import type { AgentDefinition, AgentInput, ModelInfo, TaskInfo, UasId } from '../api/types';
import { lockedProps } from '../components/gate';
import { ST, shownState } from '../components/status';
import { Advanced } from '../components/Advanced';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';
import { useT } from '../i18n';

interface Props {
  connection: ConnectionState;
  /** The server's tasks (`useWork`); an agent's state comes from its open tasks. */
  tasks: readonly TaskInfo[] | null;
  /** Shows a toast and refreshes the shared task list. */
  onDone: (message: string) => void;
  /** Opens the Permissions view. */
  onGo: (view: 'permissions') => void;
}

const NEW_AGENT: AgentInput = { id: '', name: '', profile: 'dev' };

/** An agent's state: blocked when one of its tasks waits, running when one runs, else idle (v3 `agentRows`). */
export function agentState(id: string, tasks: readonly TaskInfo[]): 'blocked' | 'running' | 'idle' {
  const mine = tasks.filter((t) => t.agent === id);
  if (mine.some((t) => t.state === 'blocked')) return 'blocked';
  return mine.some((t) => t.state === 'running') ? 'running' : 'idle';
}

/**
 * Agents view (v3, CC-023). The saved agents as one table: model, live state,
 * profile, Start / Stop. Start opens the task form below with that agent ("+ New task" opens it empty); Stop
 * stops its open tasks. All agents share one permission policy, so the page says
 * that once, above the table, instead of a per-agent column. Actions lock while
 * the API is disconnected (v3 rule 2).
 */
export function AgentsView({ connection, tasks, onDone, onGo }: Props) {
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  const [agents, setAgents] = useState<readonly AgentDefinition[] | null>(null);
  const [gated, setGated] = useState<readonly string[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [task, setTask] = useState('');
  const [model, setModel] = useState<UasId | ''>('');
  const [agent, setAgent] = useState('');
  const [starting, setStarting] = useState(false);
  /** Phase 7e: the task form shows only when asked for ("+ New task" or a row's Start). */
  const [taskOpen, setTaskOpen] = useState(false);
  /** The agent being edited; `isNew` unlocks the id field. */
  const [editing, setEditing] = useState<{ draft: AgentInput; isNew: boolean } | null>(null);
  const taskInput = useRef<HTMLInputElement>(null);
  const t = useT();
  const locked = lockedProps(connection, t);
  const live = connection === 'connected';

  const loadAgents = (): void => {
    api
      .agents()
      .then((a) => setAgents(a.agents))
      .catch((e: unknown) => setError(errText(e)));
  };

  useEffect(() => {
    let alive = true;
    api
      .models()
      .then((m) => alive && setModels(m.models))
      .catch(() => {});
    api
      .permissions()
      .then((p) => alive && setGated(p.gatedOps ?? []))
      .catch(() => {});
    loadAgents();
    return () => {
      alive = false;
    };
  }, []);

  async function startTask() {
    if (task.trim() === '' || starting) return;
    setStarting(true);
    try {
      const handle = await api.runTask({
        task: task.trim(),
        ...(model !== '' ? { model } : {}),
        ...(agent !== '' ? { agent } : {}),
      });
      setTask('');
      onDone(t('agentsView.started', { id: handle.taskId }));
    } catch (e) {
      setError(errText(e));
    } finally {
      setStarting(false);
    }
  }

  /** Stop every open task of the agent; one failure does not keep the others running. */
  async function stopAgent(id: string) {
    const open = (tasks ?? []).filter((x) => x.agent === id && (x.state === 'running' || x.state === 'blocked'));
    const results = await Promise.allSettled(open.map((x) => api.stopTask(x.id)));
    const failed = results.find((r): r is PromiseRejectedResult => r.status === 'rejected');
    onDone(failed ? t('toast.failed', { error: errText(failed.reason) }) : t('toast.stopped', { id }));
  }

  function prepare(id: string) {
    // The form must be on the page before its field can take focus.
    flushSync(() => {
      setAgent(id);
      setTaskOpen(true);
    });
    taskInput.current?.focus();
  }

  async function saveAgent(draft: AgentInput) {
    setError(null);
    try {
      // Empty optional fields are left out, not sent as "".
      await api.saveAgent({
        id: draft.id.trim(),
        name: draft.name.trim(),
        profile: draft.profile,
        ...(draft.description?.trim() ? { description: draft.description.trim() } : {}),
        ...(draft.model ? { model: draft.model } : {}),
        ...(draft.systemPrompt?.trim() ? { systemPrompt: draft.systemPrompt } : {}),
        ...(draft.maxIterations !== undefined ? { maxIterations: draft.maxIterations } : {}),
      });
      setEditing(null);
      loadAgents();
    } catch (e) {
      setError(errText(e));
    }
  }

  async function deleteAgent(id: string) {
    try {
      await api.deleteAgent(id);
      if (agent === id) setAgent('');
      setEditing(null);
      loadAgents();
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <div className="status">
      <p className="lead">
        {t('agentsView.policy')}{' '}
        {gated !== null && gated.length > 0 && (
          <>
            {t('agentsView.gated')}{' '}
            <span className="mono ink2" dir="ltr">
              {gated.join(' · ')}
            </span>
            .{' '}
          </>
        )}
        <button className="link-btn acc" onClick={() => onGo('permissions')}>
          {t('agentsView.seePermissions')}
        </button>
      </p>
      {error !== null && <p className="line error">{error}</p>}

      <section className="sec">
        <div className="sec-head">
          <h2 className="sec-title">{t('agentsView.saved')}</h2>
          <div className="sec-tools">
            <button
              className="link-btn acc"
              {...locked}
              aria-expanded={taskOpen}
              onClick={() => setTaskOpen(!taskOpen)}
            >
              {t('agentsView.newTask')}
            </button>
            <button
              className="link-btn acc"
              {...locked}
              onClick={() => setEditing({ draft: { ...NEW_AGENT }, isNew: true })}
            >
              {t('agentsView.newAgent')}
            </button>
          </div>
        </div>
        {editing !== null && (
          <AgentEditor
            draft={editing.draft}
            isNew={editing.isNew}
            models={models}
            onChange={(draft) => setEditing({ ...editing, draft })}
            onSave={() => void saveAgent(editing.draft)}
            onDelete={editing.isNew ? undefined : () => void deleteAgent(editing.draft.id)}
            onCancel={() => setEditing(null)}
            locked={locked.disabled}
          />
        )}
        <div className="grid-table">
          <div className="grow agent-row grow-head" aria-hidden="true">
            <span>{t('agentsView.colAgent')}</span>
            <span>{t('agentsView.colModel')}</span>
            <span>{t('workflowsView.colStatus')}</span>
            <span>{t('agentsView.colProfile')}</span>
            <span />
            <span />
          </div>
          {agents === null && <p className="line empty">{t('agentsView.loading')}</p>}
          {agents?.length === 0 && <p className="line empty">{t('agentsView.noAgents')}</p>}
          {agents?.map((a) => {
            const raw = agentState(a.id, tasks ?? []);
            const st = ST[shownState(raw, live)];
            const on = raw !== 'idle';
            return (
              <div key={a.id} className="grow agent-row">
                <span className="ellipsis">
                  <span className="mono name">{a.id}</span>
                  <span className="sub">
                    <bdi dir="auto">{a.description ?? a.name}</bdi>
                  </span>
                </span>
                <span className="mono ink2 ellipsis" title={a.model}>
                  {a.model ?? t('agentsView.defaultModel')}
                </span>
                <span className={`nowrap ${st.cls}`}>
                  {st.glyph} {t(st.label)}
                </span>
                <span className="chips">
                  <span className="chip">{a.profile}</span>
                  {a.maxIterations !== undefined && (
                    <span className="chip">{t('agentsView.maxSteps', { count: a.maxIterations })}</span>
                  )}
                  {a.systemPrompt !== undefined && <span className="chip">{t('agentsView.ownPrompt')}</span>}
                </span>
                <button
                  className="link-btn"
                  {...locked}
                  aria-label={`${t('agentsView.edit')} ${a.id}`}
                  onClick={() => setEditing({ draft: { ...a }, isNew: false })}
                >
                  {t('agentsView.edit')}
                </button>
                <button
                  className="row-btn"
                  {...locked}
                  aria-label={`${on ? t('agentsView.stop') : t('agentsView.start')} ${a.id}`}
                  onClick={() => (on ? void stopAgent(a.id) : prepare(a.id))}
                >
                  {on ? t('agentsView.stop') : t('agentsView.start')}
                </button>
              </div>
            );
          })}
        </div>
      </section>

      {taskOpen && (
        <section className="sec">
          <div className="sec-head">
            <h2 className="sec-title">{t('agentsView.startTitle')}</h2>
          </div>
          <div className="form">
            <div className="field grow-field">
              <label htmlFor="task">{t('agentsView.task')}</label>
              <input
                id="task"
                ref={taskInput}
                value={task}
                placeholder={t('agentsView.taskPlaceholder')}
                onChange={(e) => setTask(e.target.value)}
                onKeyDown={(e) => e.key === 'Enter' && void startTask()}
                {...locked}
              />
            </div>
            <div className="field">
              <label htmlFor="agent">{t('agentsView.agentOptional')}</label>
              <select id="agent" value={agent} onChange={(e) => setAgent(e.target.value)} {...locked}>
                <option value="">{t('agentsView.none')}</option>
                {(agents ?? []).map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name}
                  </option>
                ))}
              </select>
            </div>
            <div className="field">
              <label htmlFor="model">{t('agentsView.modelOptional')}</label>
              <select id="model" value={model} onChange={(e) => setModel(e.target.value)} {...locked}>
                <option value="">{t('agentsView.default')}</option>
                {models.map((m) => (
                  <option key={m.id} value={m.id}>
                    {m.name}
                  </option>
                ))}
              </select>
            </div>
            <button
              className="btn primary"
              onClick={() => void startTask()}
              disabled={locked.disabled || task.trim() === '' || starting}
            >
              {starting ? t('agentsView.starting') : t('agentsView.run')}
            </button>
          </div>

          <Advanced>
            <div className="sec-foot mono" dir="ltr">
              <span className="ok">$</span> uas run "task"{agent !== '' ? ` --agent ${agent}` : ''}
              {model !== '' ? ` --model ${model}` : ''}
            </div>
          </Advanced>
        </section>
      )}
    </div>
  );
}

/** A copy of `draft` without `key`: an empty form field means "not set", not `undefined` (exactOptionalPropertyTypes). */
function without(draft: AgentInput, key: 'model' | 'maxIterations'): AgentInput {
  const next = { ...draft };
  delete next[key];
  return next;
}

function AgentEditor(props: {
  draft: AgentInput;
  isNew: boolean;
  models: readonly ModelInfo[];
  onChange: (draft: AgentInput) => void;
  onSave: () => void;
  onDelete: (() => void) | undefined;
  onCancel: () => void;
  locked: boolean;
}) {
  const { draft, onChange } = props;
  const t = useT();
  return (
    <div
      className="editor"
      role="group"
      aria-label={props.isNew ? t('agentsView.editorNew') : t('agentsView.editorEdit', { id: draft.id })}
    >
      <div className="form">
        <div className="field">
          <label htmlFor="agent-id">{t('agentsView.fieldId')}</label>
          <input
            id="agent-id"
            value={draft.id}
            disabled={!props.isNew}
            onChange={(e) => onChange({ ...draft, id: e.target.value.toLowerCase() })}
          />
        </div>
        <div className="field">
          <label htmlFor="agent-name">{t('agentsView.fieldName')}</label>
          <input id="agent-name" value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
        </div>
        <div className="field grow-field">
          <label htmlFor="agent-desc">{t('agentsView.fieldRole')}</label>
          <input
            id="agent-desc"
            value={draft.description ?? ''}
            onChange={(e) => onChange({ ...draft, description: e.target.value })}
          />
        </div>
      </div>
      <div className="form">
        <div className="field">
          <label htmlFor="agent-model">{t('agentsView.fieldModel')}</label>
          <select
            id="agent-model"
            value={draft.model ?? ''}
            onChange={(e) =>
              onChange(e.target.value === '' ? without(draft, 'model') : { ...draft, model: e.target.value })
            }
          >
            <option value="">{t('agentsView.default')}</option>
            {props.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="agent-profile">{t('agentsView.fieldProfile')}</label>
          <select
            id="agent-profile"
            value={draft.profile}
            onChange={(e) => onChange({ ...draft, profile: e.target.value as AgentInput['profile'] })}
          >
            <option value="dev">dev</option>
            <option value="research">research</option>
            <option value="review">review</option>
          </select>
        </div>
        <div className="field">
          <label htmlFor="agent-iter">{t('agentsView.fieldMaxSteps')}</label>
          <input
            id="agent-iter"
            type="number"
            min={1}
            max={200}
            value={draft.maxIterations ?? ''}
            onChange={(e) =>
              onChange(
                e.target.value === ''
                  ? without(draft, 'maxIterations')
                  : { ...draft, maxIterations: Number(e.target.value) }
              )
            }
          />
        </div>
      </div>
      <div className="field">
        <label htmlFor="agent-prompt">{t('agentsView.fieldPrompt')}</label>
        <textarea
          id="agent-prompt"
          rows={4}
          value={draft.systemPrompt ?? ''}
          onChange={(e) => onChange({ ...draft, systemPrompt: e.target.value })}
        />
      </div>
      <div className="actions">
        <button
          className="btn primary"
          disabled={props.locked || draft.id.trim() === '' || draft.name.trim() === ''}
          onClick={props.onSave}
        >
          {t('agentsView.save')}
        </button>
        <button className="btn" onClick={props.onCancel}>
          {t('agentsView.cancel')}
        </button>
        {props.onDelete !== undefined && (
          <button className="btn danger push" disabled={props.locked} onClick={props.onDelete}>
            {t('agentsView.delete')}
          </button>
        )}
      </div>
    </div>
  );
}
