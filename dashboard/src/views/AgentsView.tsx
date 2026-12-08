import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { AgentDefinition, AgentInput, ModelInfo, StatusInfo, UasId } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';
import { errText } from '../hooks/usePoll';

interface Props {
  connection: ConnectionState;
}

const NEW_AGENT: AgentInput = { id: '', name: '', profile: 'dev' };

/**
 * Agents view (CC-002 + CC-004). Running tasks, saved agents (list, create,
 * edit, delete), the agent runtimes (providers), and a task-start form that
 * can run as a saved agent. Actions lock while the API is disconnected (v3 rule 2).
 */
export function AgentsView({ connection }: Props) {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  const [agents, setAgents] = useState<readonly AgentDefinition[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [task, setTask] = useState('');
  const [model, setModel] = useState<UasId | ''>('');
  const [agent, setAgent] = useState('');
  const [starting, setStarting] = useState(false);
  const [started, setStarted] = useState<string | null>(null);
  /** The agent being edited; `isNew` unlocks the id field. */
  const [editing, setEditing] = useState<{ draft: AgentInput; isNew: boolean } | null>(null);

  const loadAgents = (): void => {
    api
      .agents()
      .then((a) => setAgents(a.agents))
      .catch((e: unknown) => setError(errText(e)));
  };

  useEffect(() => {
    let alive = true;
    api
      .status()
      .then((s) => alive && setStatus(s))
      .catch(() => {});
    api
      .models()
      .then((m) => alive && setModels(m.models))
      .catch(() => {});
    loadAgents();
    return () => {
      alive = false;
    };
  }, []);

  const locked = lockedProps(connection);

  async function startTask() {
    if (task.trim() === '' || starting) return;
    setStarting(true);
    setStarted(null);
    try {
      const handle = await api.runTask({
        task: task.trim(),
        ...(model !== '' ? { model } : {}),
        ...(agent !== '' ? { agent } : {}),
      });
      setStarted(handle.taskId);
      setTask('');
    } catch (e) {
      setError(errText(e));
    } finally {
      setStarting(false);
    }
  }

  async function saveAgent(draft: AgentInput) {
    setError(null);
    try {
      // Empty optional fields are left out, not sent as "".
      await api.saveAgent({
        id: draft.id.trim(),
        name: draft.name.trim(),
        profile: draft.profile,
        ...(draft.description ? { description: draft.description } : {}),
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
      loadAgents();
    } catch (e) {
      setError(errText(e));
    }
  }

  return (
    <div>
      <div className="card">
        <h2>Running agents</h2>
        <div className="grid">
          <div className="stat">
            <div className="label">Active tasks</div>
            <div className="value">{status?.activeTasks ?? 0}</div>
          </div>
          <div className="stat">
            <div className="label">Total tasks</div>
            <div className="value">{status?.tasks ?? 0}</div>
          </div>
        </div>
      </div>

      <div className="card">
        <h2>Saved agents</h2>
        {agents === null ? (
          <p className="state">Loading…</p>
        ) : agents.length === 0 ? (
          <p className="state">No saved agents. An agent is a name + model + prompt you can reuse.</p>
        ) : (
          <table className="table">
            <thead>
              <tr>
                <th>Agent</th>
                <th>Model</th>
                <th>Profile</th>
                <th>
                  <span className="sr-only">Actions</span>
                </th>
              </tr>
            </thead>
            <tbody>
              {agents.map((a) => (
                <tr key={a.id}>
                  <td>
                    {a.name} <span className="mono dim">{a.id}</span>
                  </td>
                  <td className="mono">{a.model ?? 'default'}</td>
                  <td>{a.profile}</td>
                  <td className="row">
                    <button className="btn" {...locked} onClick={() => setEditing({ draft: { ...a }, isNew: false })}>
                      Edit
                    </button>
                    <button className="btn" {...locked} onClick={() => void deleteAgent(a.id)}>
                      Delete
                    </button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
        {editing === null ? (
          <button className="btn" {...locked} onClick={() => setEditing({ draft: { ...NEW_AGENT }, isNew: true })}>
            + New agent
          </button>
        ) : (
          <AgentEditor
            draft={editing.draft}
            isNew={editing.isNew}
            models={models}
            onChange={(draft) => setEditing({ ...editing, draft })}
            onSave={() => void saveAgent(editing.draft)}
            onCancel={() => setEditing(null)}
            locked={locked.disabled}
          />
        )}
      </div>

      <div className="card">
        <h2>Agent runtimes (providers)</h2>
        {status === null ? (
          <p className="state">Loading…</p>
        ) : status.providers.length === 0 ? (
          <p className="state">No providers configured.</p>
        ) : (
          <div>
            {status.providers.map((p) => (
              <span key={p} className="badge on">
                {p}
              </span>
            ))}
          </div>
        )}
      </div>

      <div className="card">
        <h2>Start a task</h2>
        <div className="field">
          <label htmlFor="task">Task</label>
          <input
            id="task"
            value={task}
            placeholder="Describe the task…"
            onChange={(e) => setTask(e.target.value)}
            {...locked}
          />
        </div>
        <div className="field">
          <label htmlFor="agent">Agent (optional)</label>
          <select id="agent" value={agent} onChange={(e) => setAgent(e.target.value)} {...locked}>
            <option value="">None</option>
            {(agents ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="model">Model (optional)</label>
          <select id="model" value={model} onChange={(e) => setModel(e.target.value)} {...locked}>
            <option value="">Default</option>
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
          {starting ? 'Starting…' : 'Start'}
        </button>
        {error !== null && <p className="state error">{error}</p>}
        {started !== null && (
          <p className="state">
            Started <span className="mono">{started}</span>
          </p>
        )}
        <div className="cli-hint">
          <span className="prompt">$</span> uas run "task" [--model &lt;id&gt;]
        </div>
      </div>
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
  onCancel: () => void;
  locked: boolean;
}) {
  const { draft, onChange } = props;
  return (
    <div className="gate" role="group" aria-label={props.isNew ? 'New agent' : `Edit agent ${draft.id}`}>
      <div className="row">
        <div className="field">
          <label htmlFor="agent-id">Id (a-z, 0-9, - or _)</label>
          <input
            id="agent-id"
            value={draft.id}
            disabled={!props.isNew}
            onChange={(e) => onChange({ ...draft, id: e.target.value.toLowerCase() })}
          />
        </div>
        <div className="field">
          <label htmlFor="agent-name">Name</label>
          <input id="agent-name" value={draft.name} onChange={(e) => onChange({ ...draft, name: e.target.value })} />
        </div>
      </div>
      <div className="row">
        <div className="field">
          <label htmlFor="agent-model">Model</label>
          <select
            id="agent-model"
            value={draft.model ?? ''}
            onChange={(e) =>
              onChange(e.target.value === '' ? without(draft, 'model') : { ...draft, model: e.target.value })
            }
          >
            <option value="">Default</option>
            {props.models.map((m) => (
              <option key={m.id} value={m.id}>
                {m.name}
              </option>
            ))}
          </select>
        </div>
        <div className="field">
          <label htmlFor="agent-profile">Profile</label>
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
          <label htmlFor="agent-iter">Max steps</label>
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
        <label htmlFor="agent-prompt">System prompt (empty = the profile's)</label>
        <textarea
          id="agent-prompt"
          rows={4}
          value={draft.systemPrompt ?? ''}
          onChange={(e) => onChange({ ...draft, systemPrompt: e.target.value })}
        />
      </div>
      <div className="row">
        <button
          className="btn primary"
          disabled={props.locked || draft.id.trim() === '' || draft.name.trim() === ''}
          onClick={props.onSave}
        >
          Save agent
        </button>
        <button className="btn" onClick={props.onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}
