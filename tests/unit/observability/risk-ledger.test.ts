/**
 * UAS — Risk ledger tests (IF-002).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createStorage } from '../../../src/runtime/storage/index.js';
import { RiskLedger } from '../../../src/infrastructure/observability/risk-ledger.js';
import { Tracer, readTrace } from '../../../src/infrastructure/observability/tracer.js';

describe('RiskLedger (IF-002)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-risk-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('appends events with monotonic seq and runId', () => {
    const ledger = new RiskLedger({ runId: 'run-1' });
    const e1 = ledger.record({ severity: 'warn', category: 'policy.deny', action: 'bash', outcome: 'denied' });
    const e2 = ledger.record({ severity: 'info', category: 'approval.required', action: 'write' });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(e1.runId).toBe('run-1');
    expect(e2.runId).toBe('run-1');
    expect(ledger.size).toBe(2);
  });

  it('is append-only: no delete/modify path, order preserved', () => {
    const ledger = new RiskLedger({ runId: 'run-1' });
    ledger.record({ severity: 'info', category: 'a' });
    ledger.record({ severity: 'warn', category: 'b' });
    const all = ledger.all;
    expect(all).toHaveLength(2);
    expect(all[0]?.category).toBe('a');
    expect(all[1]?.category).toBe('b');
    // There is no remove/clear API on the ledger.
    expect((ledger as unknown as Record<string, unknown>).remove).toBeUndefined();
    expect((ledger as unknown as Record<string, unknown>).clear).toBeUndefined();
  });

  it('persists to storage and survives a restart (new instance)', () => {
    const storage = createStorage({ backend: 'memory' });
    const first = new RiskLedger({ runId: 'run-1', storage });
    first.record({ severity: 'critical', category: 'secret.detected', target: 'config.json' });
    first.record({ severity: 'warn', category: 'gate.reject', action: 'commit' });

    // A new ledger over the same storage restores the prior events.
    const second = new RiskLedger({ runId: 'run-1', storage });
    expect(second.size).toBe(2);
    expect(second.all[1]?.category).toBe('gate.reject');
    // seq continues from the restored length.
    const next = second.record({ severity: 'info', category: 'after-restart' });
    expect(next.seq).toBe(3);
    storage.close();
  });

  it('does not clobber other runs in the same storage', () => {
    const storage = createStorage({ backend: 'memory' });
    const a = new RiskLedger({ runId: 'run-a', storage });
    const b = new RiskLedger({ runId: 'run-b', storage });
    a.record({ severity: 'info', category: 'a' });
    b.record({ severity: 'info', category: 'b' });
    expect(a.size).toBe(1);
    expect(b.size).toBe(1);
    expect(a.all[0]?.category).toBe('a');
    expect(b.all[0]?.category).toBe('b');
    storage.close();
  });

  it('records the default actor on events when provided', () => {
    const ledger = new RiskLedger({ runId: 'run-1', actor: 'agent-1' });
    const e = ledger.record({ severity: 'warn', category: 'policy.deny' });
    expect(e.actor).toBe('agent-1');
  });

  it('prefers an event-level actor over the default', () => {
    const ledger = new RiskLedger({ runId: 'run-1', actor: 'agent-1' });
    const e = ledger.record({ severity: 'warn', category: 'policy.deny', actor: 'agent-2' });
    expect(e.actor).toBe('agent-2');
  });

  it('queries by severity (single and list)', () => {
    const ledger = new RiskLedger({ runId: 'run-1' });
    ledger.record({ severity: 'info', category: 'a' });
    ledger.record({ severity: 'warn', category: 'b' });
    ledger.record({ severity: 'error', category: 'c' });
    expect(ledger.query({ severity: 'warn' })).toHaveLength(1);
    expect(ledger.query({ severity: ['warn', 'error'] })).toHaveLength(2);
  });

  it('queries by category / action / target / actor', () => {
    const ledger = new RiskLedger({ runId: 'run-1' });
    ledger.record({ severity: 'warn', category: 'policy.deny', action: 'bash', target: 'cmd', actor: 'a1' });
    ledger.record({ severity: 'warn', category: 'gate.reject', action: 'commit', target: 'branch', actor: 'a2' });
    expect(ledger.query({ category: 'gate.reject' })).toHaveLength(1);
    expect(ledger.query({ action: 'bash' })).toHaveLength(1);
    expect(ledger.query({ target: 'branch' })).toHaveLength(1);
    expect(ledger.query({ actor: 'a2' })).toHaveLength(1);
    expect(ledger.query({ category: 'policy.deny', action: 'bash' })).toHaveLength(1);
    expect(ledger.query({ category: 'policy.deny', action: 'commit' })).toHaveLength(0);
  });

  it('mirrors each event as a risk trace event when a tracer is set', () => {
    const tracer = new Tracer({ runId: 'run-1', dir });
    const ledger = new RiskLedger({ runId: 'run-1', tracer });
    ledger.record({ severity: 'critical', category: 'secret.detected', target: 'x' });
    const events = readTrace(tracer.path);
    const riskEvents = events.filter((e) => e.kind === 'risk');
    expect(riskEvents).toHaveLength(1);
    expect(riskEvents[0]?.data).toMatchObject({ severity: 'critical', category: 'secret.detected', target: 'x' });
  });

  it('scrubs secrets in risk event context before persisting', () => {
    const tracer = new Tracer({ runId: 'run-1', dir });
    const ledger = new RiskLedger({ runId: 'run-1', tracer });
    ledger.record({
      severity: 'critical',
      category: 'secret.detected',
      context: { value: 'sk-abcdef1234567890abcdef' },
    });
    const events = readTrace(tracer.path);
    const data = events[0]?.data as Record<string, Record<string, string>>;
    expect(data.context?.value).toContain('[REDACTED:provider API key]');
    expect(data.context?.value).not.toContain('sk-abcdef1234567890abcdef');
  });
});
