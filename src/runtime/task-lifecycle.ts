/**
 * UAS — Task lifecycle (RT-012).
 *
 * A strict state machine: create → assign → execute → verify → complete, with
 * `failed` and `cancelled` as terminal side-states. Transitions are validated
 * (illegal transitions throw), recorded in the task's `history`, and persisted
 * through the `TaskStore` so provenance survives restarts (RT-005).
 */
import { randomUUID } from 'node:crypto';
import type { UasId } from '../types/index.js';
import { TaskStore, type Task, type TaskState } from './state.js';

/** The allowed transitions of the task lifecycle. */
const TRANSITIONS: Record<TaskState, readonly TaskState[]> = {
  created: ['assigned', 'cancelled'],
  assigned: ['executing', 'cancelled'],
  executing: ['verifying', 'failed', 'cancelled'],
  verifying: ['completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

export const TERMINAL_STATES: readonly TaskState[] = ['completed', 'failed', 'cancelled'];

export function isTerminal(state: TaskState): boolean {
  return TERMINAL_STATES.includes(state);
}

export function canTransition(from: TaskState, to: TaskState): boolean {
  return TRANSITIONS[from].includes(to);
}

/** Thrown when an illegal state transition is attempted. */
export class TaskTransitionError extends Error {
  constructor(
    readonly from: TaskState,
    readonly to: TaskState
  ) {
    super(`Illegal task transition: ${from} → ${to}`);
    this.name = 'TaskTransitionError';
  }
}

export interface CreateTaskOptions {
  readonly id?: UasId;
  readonly assignee?: UasId;
  readonly description?: string;
}

/**
 * Enforces the task lifecycle state machine and persists each transition.
 */
export class TaskLifecycle {
  constructor(private readonly tasks: TaskStore) {}

  /** Create a task in the `created` state (optionally pre-assigned). */
  createTask(title: string, options: CreateTaskOptions = {}): Task {
    const now = Date.now();
    const task: Task = {
      id: options.id ?? randomUUID(),
      title,
      state: 'created',
      createdAt: now,
      updatedAt: now,
      history: [{ from: 'created', to: 'created', at: now, note: 'task created' }],
    };
    if (options.description !== undefined) task.description = options.description;
    const created = this.tasks.createTask(task);
    if (options.assignee !== undefined) {
      return this.assign(created.id, options.assignee);
    }
    return created;
  }

  /** `created` → `assigned`. */
  assign(taskId: UasId, assignee: UasId): Task {
    const task = this.get(taskId);
    this.transition(task, 'assigned');
    task.assignee = assignee;
    return this.tasks.saveTask(task);
  }

  /** `assigned` → `executing`. */
  start(taskId: UasId): Task {
    const task = this.get(taskId);
    this.transition(task, 'executing');
    return this.tasks.saveTask(task);
  }

  /** `executing` → `verifying`. */
  verify(taskId: UasId): Task {
    const task = this.get(taskId);
    this.transition(task, 'verifying');
    return this.tasks.saveTask(task);
  }

  /** `verifying` → `completed`, recording the result. */
  complete(taskId: UasId, result?: string): Task {
    const task = this.get(taskId);
    this.transition(task, 'completed');
    if (result !== undefined) task.result = result;
    return this.tasks.saveTask(task);
  }

  /** `executing`/`verifying` → `failed`, recording the error. */
  fail(taskId: UasId, error: string): Task {
    const task = this.get(taskId);
    this.transition(task, 'failed');
    task.error = error;
    return this.tasks.saveTask(task);
  }

  /** Any non-terminal state → `cancelled`. */
  cancel(taskId: UasId, note?: string): Task {
    const task = this.get(taskId);
    this.transition(task, 'cancelled', note);
    return this.tasks.saveTask(task);
  }

  getTask(taskId: UasId): Task {
    return this.get(taskId);
  }

  private get(taskId: UasId): Task {
    const task = this.tasks.getTask(taskId);
    if (task === undefined) throw new Error(`TaskLifecycle: no task "${taskId}"`);
    return task;
  }

  private transition(task: Task, to: TaskState, note?: string): void {
    if (!canTransition(task.state, to)) throw new TaskTransitionError(task.state, to);
    const from = task.state;
    const at = Date.now();
    task.state = to;
    task.updatedAt = at;
    task.history.push({ from, to, at, ...(note !== undefined ? { note } : {}) });
  }
}
