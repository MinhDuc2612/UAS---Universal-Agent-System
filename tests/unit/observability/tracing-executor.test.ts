/**
 * UAS — Tracing tool executor tests (IF-002).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionEngine, type PermissionRule } from '../../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../../src/security/sandbox.js';
import { ToolExecutor } from '../../../src/runtime/tool-executor.js';
import { TracingExecutor } from '../../../src/infrastructure/observability/tracing-executor.js';
import { RiskLedger } from '../../../src/infrastructure/observability/risk-ledger.js';
import { Tracer, readTrace } from '../../../src/infrastructure/observability/tracer.js';

function permissivePolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
  ];
}

describe('TracingExecutor (IF-002)', () => {
  let root: string;
  let dir: string;
  let executor: ToolExecutor;
  let tracer: Tracer;
  let risk: RiskLedger;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-texec-root-'));
    dir = await mkdtemp(join(tmpdir(), 'uas-texec-trace-'));
    executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
    tracer = new Tracer({ runId: 'run-1', dir });
    risk = new RiskLedger({ runId: 'run-1', tracer });
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
    await rm(dir, { recursive: true, force: true });
  });

  it('delegates definitions() and toolNames to the wrapped executor', () => {
    const tracing = new TracingExecutor({ executor, tracer, risk });
    expect(tracing.toolNames).toEqual(executor.toolNames);
    expect(tracing.definitions().map((d) => d.name)).toEqual(executor.definitions().map((d) => d.name));
  });

  it('traces a successful tool call (tool.call + tool.result)', async () => {
    const tracing = new TracingExecutor({ executor, tracer, risk });
    const result = await tracing.execute('write', { path: 'a.txt', content: 'hello' });
    expect(result.ok).toBe(true);

    const events = readTrace(tracer.path);
    const calls = events.filter((e) => e.kind === 'tool.call');
    const results = events.filter((e) => e.kind === 'tool.result');
    expect(calls).toHaveLength(1);
    expect(results).toHaveLength(1);
    expect(calls[0]?.data).toMatchObject({ tool: 'write', input: { path: 'a.txt', content: 'hello' } });
    expect(results[0]?.data).toMatchObject({ tool: 'write', ok: true });
    // A successful call does not produce a risk event.
    expect(risk.size).toBe(0);
  });

  it('records a risk event when a tool call is denied by policy', async () => {
    // A denying executor: no allow rules → default-deny.
    const denying = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([]),
    });
    const tracing = new TracingExecutor({ executor: denying, tracer, risk });
    const result = await tracing.execute('write', { path: 'a.txt', content: 'hello' });
    expect(result.ok).toBe(false);

    const riskEvents = risk.all;
    expect(riskEvents).toHaveLength(1);
    expect(riskEvents[0]?.category).toBe('tool.denied');
    expect(riskEvents[0]?.action).toBe('write');
    expect(riskEvents[0]?.outcome).toBe('denied');
  });

  it('traces a failing (unknown) tool and records a risk event', async () => {
    const tracing = new TracingExecutor({ executor, tracer, risk });
    const result = await tracing.execute('nope', {});
    expect(result.ok).toBe(false);
    expect(risk.size).toBe(1);
    const events = readTrace(tracer.path);
    expect(events.filter((e) => e.kind === 'tool.result')).toHaveLength(1);
  });

  it('scrubs secrets from tool input in the trace', async () => {
    const tracing = new TracingExecutor({ executor, tracer, risk });
    await tracing.execute('write', { path: 'k.txt', content: 'key sk-abcdef1234567890abcdef' });
    const events = readTrace(tracer.path);
    const call = events.find((e) => e.kind === 'tool.call');
    const data = call?.data as Record<string, Record<string, string>>;
    expect(data.input?.content).toContain('[REDACTED:provider API key]');
    expect(data.input?.content).not.toContain('sk-abcdef1234567890abcdef');
  });
});
