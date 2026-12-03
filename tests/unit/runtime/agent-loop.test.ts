import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionEngine, type PermissionRule } from '../../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../../src/security/sandbox.js';
import { ContextManager } from '../../../src/runtime/context-manager.js';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { SessionStore, TaskStore } from '../../../src/runtime/state.js';
import { TaskLifecycle } from '../../../src/runtime/task-lifecycle.js';
import { ToolExecutor } from '../../../src/runtime/tool-executor.js';
import { AgentLoop } from '../../../src/runtime/agent-loop.js';
import { callCount, mockProvider, resetCallCounter, textResponse, toolCallResponse } from './mock-provider.js';

function permissivePolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'allow-commands', effect: 'allow', kind: 'command' },
  ];
}

describe('agent loop (RT-001)', () => {
  let root: string;
  let executor: ToolExecutor;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-loop-'));
    executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
    resetCallCounter();
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function makeLoop(options: {
    responses: ReturnType<typeof textResponse>[];
    maxIterations?: number;
    onIteration?: (info: { iteration: number; toolCalls: readonly string[] }) => void;
  }) {
    const provider = mockProvider({ responses: options.responses });
    const loop = new AgentLoop({
      provider,
      executor,
      context: new ContextManager({ maxTokens: 100_000 }),
      model: 'mock-model',
      ...(options.maxIterations !== undefined ? { maxIterations: options.maxIterations } : {}),
      ...(options.onIteration !== undefined ? { onIteration: options.onIteration } : {}),
    });
    return loop;
  }

  it('completes a single-step task (no tools)', async () => {
    const loop = makeLoop({ responses: [textResponse('all done')] });
    const result = await loop.run('just say done');
    expect(result.ok).toBe(true);
    expect(result.finalText).toBe('all done');
    expect(result.iterations).toBe(1);
    expect(result.stopReason).toBe('end');
    expect(callCount()).toBe(1);
  });

  it('runs a multi-step task: tool call → result → final', async () => {
    const responses = [
      toolCallResponse('tc1', 'write', { path: 'out.txt', content: 'hello' }),
      toolCallResponse('tc2', 'read', { path: 'out.txt' }),
      textResponse('the file contains hello'),
    ];
    const loop = makeLoop({ responses });
    const result = await loop.run('create out.txt and read it back');
    expect(result.ok).toBe(true);
    expect(result.iterations).toBe(3);
    expect(result.finalText).toBe('the file contains hello');
    expect(result.usage.inputTokens).toBe(30);
    expect(result.usage.outputTokens).toBe(15);
  });

  it('feeds tool results back into the context', async () => {
    let seenToolResult = false;
    const provider = mockProvider({
      responses: [toolCallResponse('tc1', 'write', { path: 'out.txt', content: 'hello' }), textResponse('done')],
      onCall: (_req, index) => {
        if (index === 1) {
          const hasToolResult = _req.messages.some((m) =>
            m.content.some((b) => b.type === 'toolResult' && b.content.includes('Wrote'))
          );
          seenToolResult = hasToolResult;
        }
      },
    });
    const loop = new AgentLoop({
      provider,
      executor,
      context: new ContextManager({ maxTokens: 100_000 }),
      model: 'mock-model',
    });
    await loop.run('write a file');
    expect(seenToolResult).toBe(true);
  });

  it('caps iterations and reports maxIterations', async () => {
    // Always request a tool → never terminates naturally.
    const responses = Array.from({ length: 5 }, () => toolCallResponse('tc', 'read', { path: 'x.txt' }));
    const loop = makeLoop({ responses, maxIterations: 3 });
    const result = await loop.run('loop forever');
    expect(result.ok).toBe(false);
    expect(result.stopReason).toBe('maxIterations');
    expect(result.iterations).toBe(3);
  });

  it('reports a provider error', async () => {
    const provider = {
      async chat(): Promise<never> {
        throw new Error('boom');
      },
    };
    const loop = new AgentLoop({
      provider,
      executor,
      context: new ContextManager({ maxTokens: 100_000 }),
      model: 'mock-model',
    });
    const result = await loop.run('task');
    expect(result.ok).toBe(false);
    expect(result.stopReason).toBe('error');
    expect(result.error).toContain('boom');
  });

  it('persists the session and drives the task lifecycle', async () => {
    const storage = createStorage({ backend: 'memory' });
    const sessions = new SessionStore(storage);
    const tasks = new TaskStore(storage);
    const lifecycle = new TaskLifecycle(tasks);
    const provider = mockProvider({
      responses: [toolCallResponse('tc1', 'write', { path: 'out.txt', content: 'hello' }), textResponse('done')],
    });
    const loop = new AgentLoop({
      provider,
      executor,
      context: new ContextManager({ maxTokens: 100_000 }),
      model: 'mock-model',
      session: sessions,
      task: lifecycle,
    });
    const result = await loop.run('create a file');
    expect(result.ok).toBe(true);
    expect(result.sessionId).toBeTruthy();
    expect(result.taskId).toBeTruthy();
    // Session persisted the full conversation.
    const session = sessions.getSession(result.sessionId!);
    expect(session?.messages.length).toBeGreaterThanOrEqual(3);
    // Task reached a terminal completed state.
    const task = lifecycle.getTask(result.taskId!);
    expect(task.state).toBe('completed');
    storage.close();
  });

  it('fails the task when the loop errors', async () => {
    const storage = createStorage({ backend: 'memory' });
    const tasks = new TaskStore(storage);
    const lifecycle = new TaskLifecycle(tasks);
    const provider = {
      async chat(): Promise<never> {
        throw new Error('provider down');
      },
    };
    const loop = new AgentLoop({
      provider,
      executor,
      context: new ContextManager({ maxTokens: 100_000 }),
      model: 'mock-model',
      task: lifecycle,
    });
    const result = await loop.run('task');
    expect(result.ok).toBe(false);
    const task = lifecycle.getTask(result.taskId!);
    expect(task.state).toBe('failed');
    expect(task.error).toContain('provider down');
    storage.close();
  });

  it('invokes the onIteration callback each iteration', async () => {
    const iterations: number[] = [];
    const loop = makeLoop({
      responses: [toolCallResponse('tc1', 'write', { path: 'a.txt', content: 'x' }), textResponse('done')],
      onIteration: (info) => iterations.push(info.iteration),
    });
    await loop.run('task');
    expect(iterations).toEqual([1, 2]);
  });
});
