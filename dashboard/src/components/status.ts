import type {
  ModelInfo,
  PendingApproval,
  ProviderDetail,
  SessionSummary,
  TaskInfo,
  TaskState,
  TraceEvent,
} from '../api/types';
import type { MessageKey } from '../i18n';

/** A task state as the v3 design shows it; `idle` = no task now, `stale` = running, but the data is not live. */
export type ShownState = Exclude<TaskState, 'stopped'> | 'idle' | 'stale';

/** v3 `ST`: glyph, colour class (`.st-*` in styles.css) and word for each state. */
export const ST: Readonly<Record<ShownState, { glyph: string; cls: string; label: MessageKey }>> = {
  running: { glyph: '▶', cls: 'st-running', label: 'state.running' },
  blocked: { glyph: '⏸', cls: 'st-blocked', label: 'state.blocked' },
  failed: { glyph: '✕', cls: 'st-failed', label: 'state.failed' },
  idle: { glyph: '○', cls: 'st-idle', label: 'state.idle' },
  stale: { glyph: '◌', cls: 'st-stale', label: 'state.stale' },
  done: { glyph: '✓', cls: 'st-done', label: 'state.done' },
};

/**
 * The state to show. A task the user stopped leaves its session idle (v3);
 * while disconnected a running task is stale: nobody knows if it still runs.
 */
export function shownState(state: TaskState | 'idle', live: boolean): ShownState {
  if (state === 'stopped') return 'idle';
  return !live && state === 'running' ? 'stale' : state;
}

/**
 * The provider that serves a model. The router names it (model ids like
 * `llama3.1:8b` hold no provider); a runtime with one provider has no router.
 */
export function modelProvider(m: ModelInfo, providers: readonly ProviderDetail[]): string | undefined {
  return m.provider ?? (providers.length === 1 ? providers[0]!.id : undefined);
}

/** The NIM-backed catalog is branded UAS; its configuration id stays `nim`. */
export function providerLabel(id: string): string {
  return id === 'nim' ? 'UAS' : id;
}

/** A short id for tables: a session UUID's first 8 characters, a task's random part. */
export function shortId(id: string): string {
  if (id.startsWith('task_')) return `task_${id.slice(id.lastIndexOf('_') + 1)}`;
  return id.length > 8 ? id.slice(0, 8) : id;
}

/** One row of the Sessions table: a session and its newest task, or a task whose session is not known yet. */
export interface SessionRow {
  key: string;
  state: TaskState | 'idle';
  task: string;
  agent?: string;
  iteration?: number;
  sessionId?: string;
  taskId?: string;
  at: number;
}

/**
 * Sessions joined with the server's tasks (newest task of a session wins), newest first.
 * An approval that waits outside a task (a workflow's tool call: its `taskId` is the
 * workflow id) is a blocked row too, so the banner and the side panel can decide it.
 */
export function sessionRows(
  sessions: readonly SessionSummary[],
  tasks: readonly TaskInfo[],
  approvals: readonly PendingApproval[] = []
): SessionRow[] {
  const rows = new Map<string, SessionRow>();
  for (const t of [...tasks].sort((a, b) => b.startedAt - a.startedAt)) {
    const key = t.sessionId ?? t.id;
    if (rows.has(key)) continue;
    rows.set(key, {
      key,
      state: t.state,
      task: t.task,
      iteration: t.iteration,
      taskId: t.id,
      at: t.startedAt,
      ...(t.agent !== undefined ? { agent: t.agent } : {}),
      ...(t.sessionId !== undefined ? { sessionId: t.sessionId } : {}),
    });
  }
  const taskIds = new Set(tasks.map((t) => t.id));
  for (const a of approvals) {
    const key = a.taskId ?? a.id;
    if (taskIds.has(key) || rows.has(key)) continue;
    rows.set(key, { key, state: 'blocked', task: '', at: a.createdAt });
  }
  for (const s of sessions) {
    if (rows.has(s.id)) continue;
    rows.set(s.id, {
      key: s.id,
      state: 'idle',
      task: s.title ?? '',
      sessionId: s.id,
      at: new Date(s.updatedAt).getTime(),
    });
  }
  return [...rows.values()].sort((a, b) => b.at - a.at);
}

/** The approval that waits in this row's task (or, for a row with no task, under its key). */
export function approvalOf(row: SessionRow, approvals: readonly PendingApproval[]): PendingApproval | undefined {
  return approvals.find((a) => (a.taskId ?? a.id) === (row.taskId ?? row.key));
}

/** v3 `KC` trace kinds; the class is `.kc-<kind>` in styles.css. */
export type TraceKind = 'read' | 'edit' | 'bash' | 'gate' | 'plan' | 'err' | 'llm' | 'dlp' | 'audit';

/** A tool's trace kind from its name (`read_file` reads, `write`/`edit` edit, `bash` runs commands). */
function toolKind(tool: string): TraceKind {
  if (/bash|shell|exec|command/.test(tool)) return 'bash';
  if (/write|edit|patch|delete|move/.test(tool)) return 'edit';
  if (/read|grep|glob|list|ls|search|find/.test(tool)) return 'read';
  return 'plan';
}

/** The v3 trace kind of a recorded trace event (`GET /api/v1/runs/:id`). */
export function traceKind(e: TraceEvent): TraceKind {
  const tool = String(e.data['tool'] ?? '');
  switch (e.kind) {
    case 'iteration':
      return 'llm';
    case 'tool.call':
      return toolKind(tool);
    case 'tool.result':
      return e.data['ok'] === false ? 'err' : toolKind(tool);
    case 'gate':
    case 'decision':
      return 'gate';
    case 'risk': {
      // Categories: `secret.detected`, `approval.required`, `policy.deny`, `gate.reject`, …
      const category = String(e.data['category'] ?? '');
      if (category.startsWith('secret.')) return 'dlp';
      return /^(approval|gate|policy)\./.test(category) ? 'gate' : 'audit';
    }
    case 'error':
      return 'err';
    case 'run.end':
      return e.data['ok'] === false ? 'err' : 'plan';
    default:
      return 'plan';
  }
}

/** The first short text argument of a tool call (its path or command), cut to 120 characters. */
function firstArg(input: unknown): string {
  if (typeof input !== 'object' || input === null) return '';
  const v = Object.values(input).find((x): x is string => typeof x === 'string');
  return v === undefined ? '' : v.length > 120 ? `${v.slice(0, 119)}…` : v;
}

/** One short line for a trace event (Monitor and the session side panel). */
export function traceText(e: TraceEvent): string {
  const d = e.data;
  if (e.kind === 'tool.call') return [String(d['tool'] ?? ''), firstArg(d['input'])].filter(Boolean).join(' ');
  if (e.kind === 'tool.result')
    return `${String(d['tool'] ?? '')} ${d['ok'] === true ? 'ok' : String(d['error'] ?? 'error')}`;
  if (e.kind === 'risk') return [d['category'], d['action'], d['target']].filter(Boolean).join(' · ');
  if (e.kind === 'iteration') return `#${String(d['iteration'])} ${((d['toolCalls'] as string[]) ?? []).join(', ')}`;
  if (e.kind === 'status') return String(d['state'] ?? '');
  if (e.kind === 'run.end') return d['ok'] === true ? 'ok' : String(d['note'] ?? 'failed');
  return typeof d['note'] === 'string' ? d['note'] : '';
}
