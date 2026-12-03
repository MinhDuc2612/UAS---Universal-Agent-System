/**
 * UAS — State management (RT-005).
 *
 * Local-first session + task persistence over the pluggable `StorageBackend`
 * (M1). Sessions and tasks are JSON-serialized under namespaced keys so they
 * survive process restarts. Every record carries provenance (which agent,
 * task, and model produced it).
 *
 * The data model lives here (Session + Task); the task state machine lives in
 * `task-lifecycle.ts` to keep a clean dependency direction.
 */
import { randomUUID } from 'node:crypto';
import type { UasId } from '../types/index.js';
import type { ChatMessage } from '../intelligence/providers/interface.js';
import type { StorageBackend } from './storage/index.js';

const SESSION_PREFIX = 'session/';
const TASK_PREFIX = 'task/';

/** Provenance for a session (RT-005). */
export interface SessionProvenance {
  readonly taskId?: UasId;
  readonly agentId?: UasId;
  readonly model?: UasId;
  readonly provider?: UasId;
}

/** A persisted agent session: the full conversation plus provenance. */
export interface Session {
  readonly id: UasId;
  createdAt: number;
  updatedAt: number;
  readonly model?: UasId;
  messages: ChatMessage[];
  provenance: SessionProvenance;
  readonly metadata?: Record<string, unknown>;
}

export interface CreateSessionOptions {
  readonly id?: UasId;
  readonly model?: UasId;
  readonly provenance?: SessionProvenance;
  readonly metadata?: Record<string, unknown>;
}

/**
 * Persists agent sessions. Backed by any `StorageBackend` (SQLite by default,
 * in-memory for tests/ephemeral runs).
 */
export class SessionStore {
  constructor(private readonly storage: StorageBackend) {}

  /** Create and persist a new (empty) session. */
  createSession(options: CreateSessionOptions = {}): Session {
    const now = Date.now();
    const session: Session = {
      id: options.id ?? randomUUID(),
      createdAt: now,
      updatedAt: now,
      messages: [],
      provenance: options.provenance ?? {},
      ...(options.model !== undefined ? { model: options.model } : {}),
      ...(options.metadata !== undefined ? { metadata: options.metadata } : {}),
    };
    this.storage.set(SESSION_PREFIX + session.id, session);
    return session;
  }

  getSession(id: UasId): Session | undefined {
    return this.storage.get<Session>(SESSION_PREFIX + id);
  }

  /** Upsert a session, bumping `updatedAt`. */
  saveSession(session: Session): Session {
    const updated: Session = { ...session, updatedAt: Date.now() };
    this.storage.set(SESSION_PREFIX + session.id, updated);
    return updated;
  }

  /** Append a message to a session and persist. Throws if the session is absent. */
  appendMessage(sessionId: UasId, message: ChatMessage): Session {
    const session = this.getSession(sessionId);
    if (session === undefined) throw new Error(`SessionStore: no session "${sessionId}"`);
    const updated: Session = { ...session, messages: [...session.messages, message], updatedAt: Date.now() };
    this.storage.set(SESSION_PREFIX + sessionId, updated);
    return updated;
  }

  /** All sessions, oldest first (id as a stable tiebreaker). */
  listSessions(): Session[] {
    return this.storage
      .keys(SESSION_PREFIX)
      .map((k) => this.storage.get<Session>(k))
      .filter((s): s is Session => s !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  deleteSession(id: UasId): boolean {
    return this.storage.delete(SESSION_PREFIX + id);
  }
}

/** Task states for the lifecycle state machine (RT-012). */
export type TaskState = 'created' | 'assigned' | 'executing' | 'verifying' | 'completed' | 'failed' | 'cancelled';

/** One recorded state transition (provenance). */
export interface TaskTransition {
  readonly from: TaskState;
  readonly to: TaskState;
  readonly at: number;
  readonly note?: string;
}

/** A persisted task with its full transition history. */
export interface Task {
  readonly id: UasId;
  title: string;
  description?: string;
  state: TaskState;
  assignee?: UasId;
  createdAt: number;
  updatedAt: number;
  result?: string;
  error?: string;
  history: TaskTransition[];
}

/** Persists tasks. Backed by any `StorageBackend`. */
export class TaskStore {
  constructor(private readonly storage: StorageBackend) {}

  createTask(task: Task): Task {
    this.storage.set(TASK_PREFIX + task.id, task);
    return task;
  }

  getTask(id: UasId): Task | undefined {
    return this.storage.get<Task>(TASK_PREFIX + id);
  }

  saveTask(task: Task): Task {
    this.storage.set(TASK_PREFIX + task.id, task);
    return task;
  }

  listTasks(): Task[] {
    return this.storage
      .keys(TASK_PREFIX)
      .map((k) => this.storage.get<Task>(k))
      .filter((t): t is Task => t !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id));
  }

  deleteTask(id: UasId): boolean {
    return this.storage.delete(TASK_PREFIX + id);
  }
}
