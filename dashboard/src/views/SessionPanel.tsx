import { useEffect, useState } from 'react';
import { api } from '../api/client';
import type { ChatMessage, PendingApproval, TraceEvent } from '../api/types';
import { lockedProps } from '../components/gate';
import { ST, shortId, shownState, traceKind, traceText, type SessionRow } from '../components/status';
import type { ConnectionState } from '../hooks/useConnection';
import { errText, usePoll } from '../hooks/usePoll';
import { useT } from '../i18n';

const time = (ts: string): string => new Date(ts).toTimeString().slice(0, 8);

/**
 * The session side panel (v3, CC-022): the session's task and state, its
 * waiting approval (Approve once / Deny), its trace and Stop. App shows it as
 * the page's third column (an overlay below 1200px) on any view. A session
 * with a task shows that task's trace (`GET /api/v1/runs/<taskId>`); an older
 * session shows its messages. Every action reports through `onDone` (toast).
 */
export function SessionPanel({
  row,
  approval,
  connection,
  onClose,
  onDone,
}: {
  row: SessionRow;
  approval: PendingApproval | undefined;
  connection: ConnectionState;
  onClose: () => void;
  onDone: (message: string) => void;
}) {
  const t = useT();
  const live = connection === 'connected';
  const [events, setEvents] = useState<readonly TraceEvent[]>([]);
  const [messages, setMessages] = useState<readonly ChatMessage[] | null>(null);
  const { taskId, sessionId } = row;

  usePoll(
    () => {
      if (taskId === undefined) return;
      api
        .run(taskId)
        .then((r) => setEvents(r.events))
        .catch(() => {}); // No trace yet: the list stays empty.
    },
    2000,
    live && taskId !== undefined
  );
  useEffect(() => {
    setMessages(null);
    if (taskId !== undefined || sessionId === undefined) return;
    api
      .session(sessionId)
      .then((r) => setMessages(r.session.messages))
      .catch(() => setMessages([]));
  }, [taskId, sessionId]);

  const act = (call: Promise<unknown>, done: string): void => {
    call.then(
      () => onDone(done),
      (e: unknown) => onDone(t('toast.failed', { error: errText(e) }))
    );
  };

  const s = ST[shownState(row.state, live)];
  const id = shortId(row.key);
  // A task stops through POST /tasks/:id/stop; a workflow's waiting tool call through its approval.
  const stop =
    taskId !== undefined
      ? () => api.stopTask(taskId)
      : approval !== undefined
        ? () => api.decide(approval.id, 'stop')
        : undefined;
  const stoppable = stop !== undefined && (row.state === 'running' || row.state === 'blocked');
  // Phase 7e: Monitor's per-run counts, from the trace this panel already reads.
  const tools = events.filter((e) => e.kind === 'tool.call').length;
  const risks = events.filter((e) => e.kind === 'risk').length;

  return (
    <aside className="sp" aria-label={t('sessionsView.detail')}>
      <div className="sp-head">
        <div className="sp-title">
          <div className="mono faint">
            {id} · {row.agent ?? '—'}
          </div>
          <div className="sp-task" dir="auto">
            {row.task || '—'}
          </div>
          <div className={s.cls}>
            {s.glyph} {t(s.label)}
          </div>
        </div>
        <button className="sp-close" aria-label={t('panel.close')} onClick={onClose}>
          ×
        </button>
      </div>

      {approval !== undefined && (
        <div className="sp-gate" role="group" aria-label={t('approvalsCard.aria')}>
          <b className="warn">{t('panel.needsApproval')}</b>
          <div className="sp-gate-grid">
            <span className="dim">{t('approvalsCard.action')}</span>
            <span className="mono">
              {approval.kind} {approval.action ?? ''}
            </span>
            <span className="dim">{t('approvalsCard.target')}</span>
            <span className="mono">{approval.target}</span>
            <span className="dim">{t('approvalsCard.why')}</span>
            <span dir="auto">{approval.reason}</span>
            <span className="dim">{t('approvalsCard.impact')}</span>
            <span dir="auto">{approval.impact}</span>
          </div>
          <div className="sp-gate-actions">
            <button
              className="btn-ok"
              {...lockedProps(connection, t)}
              onClick={() => act(api.decide(approval.id, 'approve'), t('toast.approved'))}
            >
              {t('approvalsCard.approveOnce')}
            </button>
            <button
              className="btn-bad"
              {...lockedProps(connection, t)}
              onClick={() => act(api.decide(approval.id, 'deny'), t('toast.denied'))}
            >
              {t('approvalsCard.deny')}
            </button>
          </div>
          <p className="sp-note">{t('approvalsCard.note')}</p>
        </div>
      )}

      <div className="sp-sec">
        <span className="sec-title">{t(taskId !== undefined ? 'monitorView.trace' : 'sessionsView.colMessages')}</span>
        <span className="mono faint">
          {taskId !== undefined ? t('panel.events', { count: events.length }) : (messages?.length ?? '')}
        </span>
        {taskId !== undefined && (
          <span className={risks > 0 ? 'mono err' : 'mono faint'}>
            {t('monitorView.colTools')} {tools} · {t('monitorView.colRisk')} {risks}
          </span>
        )}
      </div>
      <div className="sp-body">
        {taskId !== undefined
          ? events.map((e) => {
              const kind = traceKind(e);
              return (
                <div key={e.seq} className="sp-event">
                  <span className="mono faint">{time(e.ts)}</span>
                  <span className={`mono kc-${kind}`}>{kind}</span>
                  <span className="mono ink2 break" dir="auto">
                    {traceText(e)}
                  </span>
                </div>
              );
            })
          : messages?.map((m, i) => <MessageRow key={i} message={m} />)}
      </div>

      <div className="sp-foot">
        {stoppable && (
          <button
            className="btn-bad"
            {...lockedProps(connection, t)}
            onClick={() => act(stop(), t('toast.stopped', { id }))}
          >
            {t('panel.stop')}
          </button>
        )}
        {sessionId !== undefined && <span className="mono faint end">uas session inspect {sessionId}</span>}
      </div>
    </aside>
  );
}

function MessageRow({ message }: { message: ChatMessage }) {
  const text = message.content
    .filter((b) => b.type === 'text')
    .map((b) => (b.type === 'text' ? b.text : ''))
    .join('\n');
  const toolCalls = message.content.filter((b) => b.type === 'toolCall');
  return (
    <div className="msg">
      <div className="role">{message.role}</div>
      {text !== '' && (
        <div className="body" dir="auto">
          {text}
        </div>
      )}
      {toolCalls.map((tc) => (
        <div key={tc.id} className="mono faint">
          ⚙ {tc.name}
        </div>
      ))}
    </div>
  );
}
