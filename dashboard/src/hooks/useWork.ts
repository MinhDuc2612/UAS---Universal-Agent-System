import { useCallback, useState } from 'react';
import { api } from '../api/client';
import type { PendingApproval, SessionSummary, TaskInfo } from '../api/types';
import { usePoll } from './usePoll';

/** How often the live work is read (tasks, approvals, sessions). */
const WORK_MS = 2000;

export interface Work {
  /** `null` until the first answer. */
  tasks: readonly TaskInfo[] | null;
  approvals: readonly PendingApproval[];
  sessions: readonly SessionSummary[] | null;
  /** Read again now (after Approve / Deny / Stop). */
  refresh: () => void;
}

/**
 * The server's live work, polled while connected (CC-022): tasks, waiting
 * approvals and sessions. One source for the Status page, the Sessions page,
 * the gate banner, the nav badge and the side panel. While disconnected the
 * last answer stays (shown dimmed, running tasks as stale).
 */
export function useWork(live: boolean): Work {
  const [tasks, setTasks] = useState<readonly TaskInfo[] | null>(null);
  const [approvals, setApprovals] = useState<readonly PendingApproval[]>([]);
  const [sessions, setSessions] = useState<readonly SessionSummary[] | null>(null);
  const refresh = useCallback(() => {
    api
      .tasks()
      .then((r) => setTasks(r.tasks))
      .catch(() => {});
    api
      .approvals()
      .then((r) => setApprovals(r.approvals))
      .catch(() => {});
    api
      .sessions()
      .then((r) => setSessions(r.sessions))
      .catch(() => {});
  }, []);
  usePoll(refresh, WORK_MS, live);
  return { tasks, approvals, sessions, refresh };
}
