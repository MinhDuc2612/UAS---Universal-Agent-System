import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ModelInfo, StatusInfo, UasId } from '../api/types';
import { lockedProps } from '../components/gate';
import type { ConnectionState } from '../hooks/useConnection';

interface Props {
  connection: ConnectionState;
}

/**
 * Agents view (CC-002). Surfaces the agent runtimes (providers) and the
 * in-flight tasks ("running agents"), plus a task-start form. The Start action
 * is locked while the API is disconnected (v3 rule 2).
 */
export function AgentsView({ connection }: Props) {
  const [status, setStatus] = useState<StatusInfo | null>(null);
  const [models, setModels] = useState<readonly ModelInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [task, setTask] = useState('');
  const [model, setModel] = useState<UasId | ''>('');
  const [starting, setStarting] = useState(false);
  const [started, setStarted] = useState<string | null>(null);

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
      });
      setStarted(handle.taskId);
      setTask('');
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    } finally {
      setStarting(false);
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
