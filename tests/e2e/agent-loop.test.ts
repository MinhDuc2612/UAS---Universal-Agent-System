/**
 * UAS — M4 gate: agent loop E2E.
 *
 * `uas run "create a file and read it back"` completes headless with a mocked
 * provider and a real tool executor on a temp dir. Verifies: tools execute,
 * context stays in budget (compaction triggers), the session persists, and the
 * task lifecycle transitions correctly.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionEngine, type PermissionRule } from '../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../src/security/sandbox.js';
import { ContextManager } from '../../src/runtime/context-manager.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { SessionStore, TaskStore } from '../../src/runtime/state.js';
import { TaskLifecycle } from '../../src/runtime/task-lifecycle.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import { AgentLoop } from '../../src/runtime/agent-loop.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

function permissivePolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'allow-commands', effect: 'allow', kind: 'command' },
  ];
}

describe('M4 E2E — agent loop completes a task headless', () => {
  let root: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-e2e-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('creates a file and reads it back', async () => {
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
    const storage = createStorage({ backend: 'memory' });
    const sessions = new SessionStore(storage);
    const lifecycle = new TaskLifecycle(new TaskStore(storage));

    // A small budget so compaction is exercised as the conversation grows.
    const context = new ContextManager({ maxTokens: 2000, compactionThreshold: 0.6, keepRecent: 2 });

    const provider = mockProvider({
      responses: [
        toolCallResponse('tc-write', 'write', { path: 'notes.txt', content: 'remember this' }),
        toolCallResponse('tc-read', 'read', { path: 'notes.txt' }),
        textResponse('I created notes.txt and it contains "remember this".'),
      ],
    });

    const loop = new AgentLoop({
      provider,
      executor,
      context,
      model: 'mock-model',
      session: sessions,
      task: lifecycle,
    });

    const result = await loop.run('create a file and read it back');

    // The task completed successfully.
    expect(result.ok).toBe(true);
    expect(result.stopReason).toBe('end');
    expect(result.finalText).toContain('remember this');

    // The file was actually created on disk by the real tool executor.
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(root, 'notes.txt'), 'utf8')).toBe('remember this');

    // Context stayed within budget.
    expect(context.totalTokens()).toBeLessThanOrEqual(2000);

    // The session persisted the full conversation.
    const session = sessions.getSession(result.sessionId!);
    expect(session).toBeDefined();
    expect(session?.messages.length).toBeGreaterThanOrEqual(3);
    const roles = session?.messages.map((m) => m.role) ?? [];
    expect(roles).toContain('user');
    expect(roles).toContain('assistant');
    expect(roles).toContain('tool');

    // The task lifecycle reached a terminal completed state with full history.
    const task = lifecycle.getTask(result.taskId!);
    expect(task.state).toBe('completed');
    expect(task.history.map((h) => h.to)).toEqual(['created', 'assigned', 'executing', 'verifying', 'completed']);

    storage.close();
  });

  it('compaction triggers as the conversation grows', async () => {
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
    // Tiny budget + low threshold → compaction fires within a few turns.
    const context = new ContextManager({ maxTokens: 300, compactionThreshold: 0.5, keepRecent: 1 });
    const responses = [
      toolCallResponse('tc1', 'write', { path: 'a.txt', content: 'x'.repeat(200) }),
      toolCallResponse('tc2', 'read', { path: 'a.txt' }),
      textResponse('done'),
    ];
    const provider = mockProvider({ responses });
    const loop = new AgentLoop({
      provider,
      executor,
      context,
      model: 'mock-model',
    });
    const result = await loop.run('task');
    expect(result.ok).toBe(true);
    expect(context.totalTokens()).toBeLessThanOrEqual(300);
  });
});
