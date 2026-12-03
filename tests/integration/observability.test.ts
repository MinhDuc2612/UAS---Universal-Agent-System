/**
 * UAS — M6 integration test: a run produces a complete, secret-free JSONL
 * trace (IF-002).
 *
 * Wires the real M4 `AgentLoop` with a real `ToolExecutor` (wrapped in a
 * `TracingExecutor`) and a `RunObserver`, driven by a deterministic mock
 * provider (no network, no live keys). Verifies the M6 completion criteria:
 * every agent action is traceable, the trace is queryable, and no secrets
 * appear in the trace file.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionEngine, type PermissionRule } from '../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../src/security/sandbox.js';
import { AgentLoop } from '../../src/runtime/agent-loop.js';
import { ContextManager } from '../../src/runtime/context-manager.js';
import { ToolExecutor } from '../../src/runtime/tool-executor.js';
import { RunObserver } from '../../src/infrastructure/observability/observer.js';
import { TracingExecutor } from '../../src/infrastructure/observability/tracing-executor.js';
import { readTrace } from '../../src/infrastructure/observability/tracer.js';
import { readAuditLog } from '../../src/security/audit-log.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

function permissivePolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
  ];
}

describe('M6 observability integration (IF-002)', () => {
  let root: string;
  let traceDir: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-m6-root-'));
    traceDir = await mkdtemp(join(tmpdir(), 'uas-m6-trace-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(traceDir, { recursive: true, force: true });
  });

  it('a run produces a complete JSONL trace with no secrets', async () => {
    // The model: write a file (whose content contains a planted secret), then
    // finish with a text reply.
    const provider = mockProvider({
      responses: [
        toolCallResponse('tc1', 'write', { path: 'note.txt', content: 'api key sk-abcdef1234567890abcdef' }),
        textResponse('all done'),
      ],
    });
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
    const observer = new RunObserver({ runId: 'm6-run', traceDir, actor: 'agent-loop' });
    const tracing = new TracingExecutor({ executor, tracer: observer.tracer, risk: observer.risk });

    const loop = new AgentLoop({
      provider,
      executor: tracing,
      context: new ContextManager(),
      model: 'mock-model',
      maxIterations: 5,
      onIteration: (info) =>
        observer.iteration({
          iteration: info.iteration,
          toolCalls: info.toolCalls,
          inputTokens: info.usage.inputTokens,
          outputTokens: info.usage.outputTokens,
        }),
    });

    observer.start('m6 integration');
    const result = await loop.run('write a note');
    observer.end(result.ok, result.stopReason);

    expect(result.ok).toBe(true);

    // The trace is a complete, ordered JSONL record of the run.
    const events = readTrace(observer.tracePath);
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe('run.start');
    expect(kinds).toContain('iteration');
    expect(kinds).toContain('tool.call');
    expect(kinds).toContain('tool.result');
    expect(kinds).toContain('status');
    expect(kinds[kinds.length - 1]).toBe('run.end');

    // Every event belongs to the run and carries a seq + timestamp.
    for (const e of events) {
      expect(e.runId).toBe('m6-run');
      expect(e.seq).toBeGreaterThan(0);
      expect(new Date(e.ts).toISOString()).toBe(e.ts);
    }

    // The tool call + result are traceable (the write happened).
    const call = events.find((e) => e.kind === 'tool.call');
    expect(call?.data).toMatchObject({ tool: 'write' });
    const toolResult = events.find((e) => e.kind === 'tool.result');
    expect(toolResult?.data).toMatchObject({ tool: 'write', ok: true });

    // The status snapshots were emitted (running → completed).
    expect(observer.status.emitted).toBeGreaterThanOrEqual(2);
    expect(observer.status.last?.state).toBe('completed');

    // No secret appears anywhere in the trace file (the planted key is scrubbed).
    const raw = events.map((e) => JSON.stringify(e)).join('\n');
    expect(raw).not.toContain('sk-abcdef1234567890abcdef');
    expect(raw).toContain('[REDACTED:provider API key]');
  });

  it('a run captures every agent action in the append-only audit log (SG-012)', async () => {
    // The model: write a file, then finish with a text reply.
    const provider = mockProvider({
      responses: [toolCallResponse('tc1', 'write', { path: 'note.txt', content: 'hello' }), textResponse('all done')],
    });
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
    const auditDir = join(root, 'audit');
    const observer = new RunObserver({ runId: 'm6b-run', traceDir, auditDir, actor: 'agent-loop' });
    const tracing = new TracingExecutor({ executor, tracer: observer.tracer, risk: observer.risk });

    // The runtime records each tool action in the audit log as it happens.
    const loop = new AgentLoop({
      provider,
      executor: {
        definitions: () => tracing.definitions(),
        execute: async (name: string, input: Record<string, unknown>) => {
          const result = await tracing.execute(name, input);
          observer.auditAction('tool.call', {
            target: name,
            outcome: result.ok ? 'ok' : 'denied',
            context: { path: (input.path as string | undefined) ?? undefined },
          });
          return result;
        },
      },
      context: new ContextManager(),
      model: 'mock-model',
      maxIterations: 5,
    });

    observer.start('m6b integration');
    const result = await loop.run('write a note');
    observer.end(result.ok, result.stopReason);

    expect(result.ok).toBe(true);

    // The write tool call was captured in the audit log with actor + target + outcome.
    expect(observer.audit.query({ action: 'tool.call', target: 'write' })).toHaveLength(1);
    const entry = observer.audit.all[0];
    expect(entry?.actor).toBe('agent-loop');
    expect(entry?.outcome).toBe('ok');
    expect(entry?.context).toMatchObject({ path: 'note.txt' });

    // The audit log is a durable JSONL file on disk (survives restarts).
    const onDisk = readAuditLog(observer.audit.path);
    expect(onDisk).toHaveLength(1);
    expect(onDisk[0]?.action).toBe('tool.call');
  });

  it('a denied tool call is captured in the risk ledger and trace', async () => {
    // A provider that requests a write; a denying executor (no allow rules).
    const provider = mockProvider({
      responses: [toolCallResponse('tc1', 'write', { path: 'x.txt', content: 'hi' }), textResponse('done')],
    });
    const executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([]),
    });
    const observer = new RunObserver({ runId: 'm6-deny', traceDir, actor: 'agent-loop' });
    const tracing = new TracingExecutor({ executor, tracer: observer.tracer, risk: observer.risk });

    const loop = new AgentLoop({
      provider,
      executor: tracing,
      context: new ContextManager(),
      model: 'mock-model',
      maxIterations: 5,
    });
    observer.start();
    await loop.run('write x');
    observer.end(true);

    // The denied write produced a risk event (mirrored into the trace).
    expect(observer.risk.query({ category: 'tool.denied' })).toHaveLength(1);
    const events = readTrace(observer.tracePath);
    expect(events.some((e) => e.kind === 'risk' && e.data.category === 'tool.denied')).toBe(true);
  });
});
