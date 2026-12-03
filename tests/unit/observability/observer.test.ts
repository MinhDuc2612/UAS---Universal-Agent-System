/**
 * UAS — RunObserver composite tests (IF-002).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { RunObserver } from '../../../src/infrastructure/observability/observer.js';
import { readTrace } from '../../../src/infrastructure/observability/tracer.js';

describe('RunObserver (IF-002)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-observer-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('generates a run id when none is provided', () => {
    const obs = new RunObserver({ traceDir: dir });
    expect(typeof obs.runId).toBe('string');
    expect(obs.runId.length).toBeGreaterThan(0);
  });

  it('uses a provided run id', () => {
    const obs = new RunObserver({ runId: 'fixed-run', traceDir: dir });
    expect(obs.runId).toBe('fixed-run');
  });

  it('brackets a run with run.start and run.end + status snapshots', () => {
    const obs = new RunObserver({ runId: 'run-1', traceDir: dir });
    obs.start('beginning');
    obs.iteration({ iteration: 1, toolCalls: ['read'], inputTokens: 10, outputTokens: 5 });
    obs.end(true, 'done');

    const events = readTrace(obs.tracePath);
    const kinds = events.map((e) => e.kind);
    expect(kinds).toContain('run.start');
    expect(kinds).toContain('iteration');
    expect(kinds).toContain('status');
    expect(kinds).toContain('run.end');
    // The final status snapshot is completed.
    expect(obs.status.last?.state).toBe('completed');
  });

  it('records a failed run end with a failed status', () => {
    const obs = new RunObserver({ runId: 'run-2', traceDir: dir });
    obs.start();
    obs.end(false, 'boom');
    expect(obs.status.last?.state).toBe('failed');
  });

  it('records a gate rejection as a risk event', () => {
    const obs = new RunObserver({ runId: 'run-3', traceDir: dir });
    obs.gate({ name: 'commit', decision: 'reject', error: 'not allowed' });
    expect(obs.risk.size).toBe(1);
    expect(obs.risk.all[0]?.category).toBe('gate.reject');
    const events = readTrace(obs.tracePath);
    expect(events.some((e) => e.kind === 'gate' && e.data.decision === 'reject')).toBe(true);
  });

  it('does not record a risk event for an approved gate', () => {
    const obs = new RunObserver({ runId: 'run-4', traceDir: dir });
    obs.gate({ name: 'commit', decision: 'approve' });
    expect(obs.risk.size).toBe(0);
  });

  it('records a handoff event', () => {
    const obs = new RunObserver({ runId: 'run-5', traceDir: dir });
    obs.handoff({ from: 'orchestrator', to: 'subagent-1', task: 'plan' });
    const events = readTrace(obs.tracePath);
    const handoff = events.find((e) => e.kind === 'handoff');
    expect(handoff?.data).toMatchObject({ from: 'orchestrator', to: 'subagent-1', task: 'plan' });
  });

  it('records a custom risk event', () => {
    const obs = new RunObserver({ runId: 'run-6', traceDir: dir });
    obs.riskEvent({ severity: 'critical', category: 'secret.detected', target: 'config.json' });
    expect(obs.risk.query({ category: 'secret.detected' })).toHaveLength(1);
  });

  it('persists the risk ledger to storage', () => {
    const storage = createStorage({ backend: 'memory' });
    const obs = new RunObserver({ runId: 'run-7', traceDir: dir, storage });
    obs.riskEvent({ severity: 'warn', category: 'policy.deny', action: 'bash' });
    // A fresh observer over the same storage + run id restores the ledger.
    const obs2 = new RunObserver({ runId: 'run-7', traceDir: dir, storage });
    expect(obs2.risk.size).toBe(1);
    storage.close();
  });

  it('scrubs secrets from trace payloads end-to-end', () => {
    const obs = new RunObserver({ runId: 'run-8', traceDir: dir });
    obs.record('tool.result', { output: 'token ghp_abcdefghijklmnop1234' });
    const events = readTrace(obs.tracePath);
    const data = events.find((e) => e.kind === 'tool.result')?.data as Record<string, string>;
    expect(data.output).toContain('[REDACTED:GitHub token]');
    expect(data.output).not.toContain('ghp_abcdefghijklmnop1234');
  });

  it('exposes an append-only audit log (SG-012) on the composite', () => {
    const obs = new RunObserver({ runId: 'run-9', traceDir: dir, auditDir: dir, actor: 'agent-loop' });
    obs.auditAction('tool.call', { target: 'write', outcome: 'ok' });
    obs.auditAction('policy.violation', { target: 'bash', outcome: 'denied' });
    expect(obs.audit.size).toBe(2);
    expect(obs.audit.all[0]?.action).toBe('tool.call');
    expect(obs.audit.all[1]?.actor).toBe('agent-loop');
  });

  it('audit log survives a restart across observers sharing a directory (SG-012)', () => {
    const obs1 = new RunObserver({ runId: 'run-a', traceDir: dir, auditDir: dir });
    obs1.auditAction('file.write', { target: 'a.txt', outcome: 'ok' });
    obs1.auditAction('network.call', { target: 'https://x', outcome: 'ok' });
    // A fresh observer over the same audit dir restores the prior entries.
    const obs2 = new RunObserver({ runId: 'run-b', traceDir: dir, auditDir: dir });
    expect(obs2.audit.size).toBe(2);
    expect(obs2.audit.query({ action: 'network.call' })).toHaveLength(1);
  });
});
