import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../../src/intelligence/providers/interface.js';
import { createStorage, type StorageBackend } from '../../../src/runtime/storage/index.js';
import { SessionStore, TaskStore } from '../../../src/runtime/state.js';
import { TaskLifecycle, TaskTransitionError, canTransition, isTerminal } from '../../../src/runtime/task-lifecycle.js';

const msg = (role: 'user' | 'assistant', text: string): ChatMessage => ({
  role,
  content: [{ type: 'text', text }],
});

describe('session store (RT-005)', () => {
  let storage: StorageBackend;
  let store: SessionStore;

  beforeEach(() => {
    storage = createStorage({ backend: 'memory' });
    store = new SessionStore(storage);
  });
  afterEach(() => storage.close());

  it('creates, appends, and reads a session', () => {
    const s = store.createSession({ model: 'm1', provenance: { agentId: 'a1' } });
    expect(s.messages).toHaveLength(0);
    store.appendMessage(s.id, msg('user', 'hello'));
    store.appendMessage(s.id, msg('assistant', 'hi'));
    const loaded = store.getSession(s.id);
    expect(loaded?.messages).toHaveLength(2);
    expect(loaded?.provenance.agentId).toBe('a1');
    expect(loaded?.model).toBe('m1');
  });

  it('persists across a storage "restart" (new store, same backend)', () => {
    const s = store.createSession({ model: 'm1' });
    store.appendMessage(s.id, msg('user', 'persist me'));
    // Simulate a restart: a fresh store over the same storage.
    const reloaded = new SessionStore(storage);
    const loaded = reloaded.getSession(s.id);
    expect(loaded?.messages).toHaveLength(1);
    expect(loaded?.messages[0]?.content[0]).toMatchObject({ type: 'text', text: 'persist me' });
  });

  it('lists sessions and deletes', () => {
    const a = store.createSession();
    const b = store.createSession();
    const ids = store.listSessions().map((s) => s.id);
    expect(ids).toContain(a.id);
    expect(ids).toContain(b.id);
    expect(ids).toHaveLength(2);
    expect(store.deleteSession(a.id)).toBe(true);
    expect(store.getSession(a.id)).toBeUndefined();
  });

  it('throws when appending to a missing session', () => {
    expect(() => store.appendMessage('nope', msg('user', 'x'))).toThrow(/no session/);
  });
});

describe('task store + lifecycle (RT-005, RT-012)', () => {
  let storage: StorageBackend;
  let tasks: TaskStore;
  let lifecycle: TaskLifecycle;

  beforeEach(() => {
    storage = createStorage({ backend: 'memory' });
    tasks = new TaskStore(storage);
    lifecycle = new TaskLifecycle(tasks);
  });
  afterEach(() => storage.close());

  it('walks the full happy path with provenance history', () => {
    const t = lifecycle.createTask('do the thing', { description: 'desc' });
    expect(t.state).toBe('created');
    lifecycle.assign(t.id, 'agent-1');
    expect(lifecycle.getTask(t.id).state).toBe('assigned');
    lifecycle.start(t.id);
    expect(lifecycle.getTask(t.id).state).toBe('executing');
    lifecycle.verify(t.id);
    expect(lifecycle.getTask(t.id).state).toBe('verifying');
    lifecycle.complete(t.id, 'done!');
    const final = lifecycle.getTask(t.id);
    expect(final.state).toBe('completed');
    expect(final.result).toBe('done!');
    expect(final.assignee).toBe('agent-1');
    // History records every transition.
    expect(final.history.map((h) => h.to)).toEqual(['created', 'assigned', 'executing', 'verifying', 'completed']);
    expect(isTerminal(final.state)).toBe(true);
  });

  it('rejects illegal transitions', () => {
    const t = lifecycle.createTask('t');
    expect(() => lifecycle.start(t.id)).toThrow(TaskTransitionError); // created → executing illegal
    expect(canTransition('created', 'executing')).toBe(false);
    expect(canTransition('created', 'assigned')).toBe(true);
  });

  it('records a failure from executing', () => {
    const t = lifecycle.createTask('t');
    lifecycle.assign(t.id, 'a');
    lifecycle.start(t.id);
    lifecycle.fail(t.id, 'boom');
    const final = lifecycle.getTask(t.id);
    expect(final.state).toBe('failed');
    expect(final.error).toBe('boom');
    expect(isTerminal(final.state)).toBe(true);
  });

  it('cancels from a non-terminal state', () => {
    const t = lifecycle.createTask('t');
    lifecycle.cancel(t.id, 'user stopped');
    expect(lifecycle.getTask(t.id).state).toBe('cancelled');
  });

  it('persists task state across a storage "restart"', () => {
    const t = lifecycle.createTask('persist');
    lifecycle.assign(t.id, 'a');
    lifecycle.start(t.id);
    const reloaded = new TaskLifecycle(new TaskStore(storage));
    expect(reloaded.getTask(t.id).state).toBe('executing');
    expect(reloaded.getTask(t.id).history).toHaveLength(3);
  });
});

describe('task store persistence on SQLite (RT-005)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-state-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('persists sessions and tasks to a SQLite file', () => {
    const path = join(dir, 'state.db');
    const first = createStorage({ backend: 'sqlite', sqlitePath: path });
    const sessions = new SessionStore(first);
    const s = sessions.createSession({ model: 'm' });
    sessions.appendMessage(s.id, msg('user', 'sqlite'));
    const tasks = new TaskStore(first);
    const lifecycle = new TaskLifecycle(tasks);
    const t = lifecycle.createTask('sqlite task');
    lifecycle.assign(t.id, 'a');
    first.close();

    // Reopen from disk.
    const second = createStorage({ backend: 'sqlite', sqlitePath: path });
    const reloadedSessions = new SessionStore(second);
    expect(reloadedSessions.getSession(s.id)?.messages).toHaveLength(1);
    const reloadedTasks = new TaskLifecycle(new TaskStore(second));
    expect(reloadedTasks.getTask(t.id).state).toBe('assigned');
    second.close();
  });
});
