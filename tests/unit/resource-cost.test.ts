/**
 * UAS — Resource & cost management unit tests (IF-008).
 *
 * Verifies:
 * - Cost attribution: cost computed per model from the price table (unknown
 *   models cost 0, matching the IN-007 router); totals + per
 *   user/project/agent/model attribution.
 * - Quotas: `ResourceBudget` enforces cost/token/call limits (fail-closed);
 *   `check` does not mutate; `consume` records usage.
 * - Resource monitoring: `ResourceMonitor` samples RAM/CPU (+ injected
 *   storage/GPU); `ResourceQuota` flags a snapshot that exceeds limits.
 * - `CostManager`: `checkCall` projects without consuming; `recordCall`
 *   attributes + consumes and records a `spending.breach` in the SG-012 audit
 *   log when a limit is crossed; offline/local-model operation is unaffected
 *   (a local model costs 0 and stays within quota by default).
 *
 * NO network, NO live keys.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/security/audit-log.js';
import {
  CostLedger,
  CostManager,
  ResourceBudget,
  ResourceMonitor,
  ResourceQuota,
  costForModel,
  type ResourceSnapshot,
} from '../../src/infrastructure/resource-cost/index.js';

describe('costForModel (IF-008)', () => {
  const prices = new Map([['claude-x', { inputPerMTokens: 3, outputPerMTokens: 15 }]]);
  it('computes cost from the price table (USD per 1M tokens)', () => {
    expect(costForModel(prices, 'claude-x', { inputTokens: 1_000_000, outputTokens: 1_000_000 })).toBeCloseTo(18, 6);
  });
  it('costs 0 for an unknown model (local models)', () => {
    expect(costForModel(prices, 'llama-3-local', { inputTokens: 5_000, outputTokens: 5_000 })).toBe(0);
  });
});

describe('CostLedger (IF-008 attribution)', () => {
  const prices = new Map([
    ['claude-x', { inputPerMTokens: 3, outputPerMTokens: 15 }],
    ['gpt-y', { inputPerMTokens: 3, outputPerMTokens: 15 }],
  ]);

  it('records a call and computes cost from the price table', () => {
    const ledger = new CostLedger(prices);
    const rec = ledger.record({ provider: 'anthropic', model: 'claude-x', inputTokens: 1000, outputTokens: 500 });
    expect(rec.costUsd).toBeCloseTo((1000 * 3 + 500 * 15) / 1_000_000, 9);
    expect(ledger.totalCostUsd()).toBeCloseTo(rec.costUsd, 9);
  });

  it('costs 0 for a local (unknown) model', () => {
    const ledger = new CostLedger(prices);
    const rec = ledger.record({ provider: 'ollama', model: 'llama-3-local', inputTokens: 100, outputTokens: 100 });
    expect(rec.costUsd).toBe(0);
  });

  it('attributes cost per user/project/agent', () => {
    const ledger = new CostLedger(prices);
    ledger.record({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1000,
      outputTokens: 0,
      attribution: { user: 'alice', project: 'proj-a', agent: 'agent-1' },
    });
    ledger.record({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 2000,
      outputTokens: 0,
      attribution: { user: 'bob', project: 'proj-b', agent: 'agent-2' },
    });
    const attrs = ledger.attribution();
    expect(attrs).toHaveLength(2);
    const alice = attrs.find((a) => a.user === 'alice');
    expect(alice?.costUsd).toBeCloseTo((1000 * 3) / 1_000_000, 9);
    expect(alice?.models).toEqual(['claude-x']);
    expect(alice?.calls).toBe(1);
  });

  it('aggregates by model', () => {
    const ledger = new CostLedger(prices);
    ledger.record({ provider: 'anthropic', model: 'claude-x', inputTokens: 1000, outputTokens: 0 });
    ledger.record({ provider: 'openai', model: 'gpt-y', inputTokens: 1000, outputTokens: 0 });
    ledger.record({ provider: 'anthropic', model: 'claude-x', inputTokens: 1000, outputTokens: 0 });
    const byModel = ledger.byModel();
    const claude = byModel.find((m) => m.model === 'claude-x');
    expect(claude?.calls).toBe(2);
    expect(claude?.inputTokens).toBe(2000);
  });

  it('setPrice overrides a model price', () => {
    const ledger = new CostLedger(prices);
    ledger.setPrice('claude-x', { inputPerMTokens: 6, outputPerMTokens: 30 });
    const rec = ledger.record({ provider: 'anthropic', model: 'claude-x', inputTokens: 1_000_000, outputTokens: 0 });
    expect(rec.costUsd).toBeCloseTo(6, 9);
  });

  it('totalTokens sums input + output', () => {
    const ledger = new CostLedger(prices);
    ledger.record({ provider: 'anthropic', model: 'claude-x', inputTokens: 100, outputTokens: 50 });
    ledger.record({ provider: 'anthropic', model: 'claude-x', inputTokens: 10, outputTokens: 5 });
    expect(ledger.totalTokens()).toEqual({ inputTokens: 110, outputTokens: 55 });
  });
});

describe('ResourceBudget (IF-008 quotas)', () => {
  it('allows usage within limits', () => {
    const budget = new ResourceBudget({ maxCostUsd: 1, maxCalls: 10 });
    expect(budget.check({ costUsd: 0.5, calls: 1 }).allowed).toBe(true);
  });

  it('fails closed when a limit would be exceeded', () => {
    const budget = new ResourceBudget({ maxCostUsd: 1 });
    const check = budget.check({ costUsd: 2 });
    expect(check.allowed).toBe(false);
    expect(check.reasons.length).toBe(1);
    expect(check.reasons[0]).toContain('cost');
  });

  it('check does not mutate the budget', () => {
    const budget = new ResourceBudget({ maxCostUsd: 1 });
    budget.check({ costUsd: 5 });
    expect(budget.usage().costUsd).toBe(0);
  });

  it('consume records usage and reports a breach when crossed', () => {
    const budget = new ResourceBudget({ maxCostUsd: 1 });
    const first = budget.consume({ costUsd: 0.8 });
    expect(first.allowed).toBe(true);
    const second = budget.consume({ costUsd: 0.5 });
    expect(second.allowed).toBe(false);
    expect(budget.isExhausted()).toBe(true);
  });

  it('enforces token and call limits', () => {
    const budget = new ResourceBudget({ maxTotalTokens: 100, maxCalls: 3 });
    expect(budget.check({ inputTokens: 50, outputTokens: 50, calls: 1 }).allowed).toBe(true);
    expect(budget.check({ inputTokens: 150, outputTokens: 0, calls: 1 }).allowed).toBe(false);
    expect(budget.check({ calls: 4 }).allowed).toBe(false);
  });

  it('is unbounded when no limits are set', () => {
    const budget = new ResourceBudget();
    expect(budget.check({ costUsd: 1e9, calls: 1e9, inputTokens: 1e9, outputTokens: 1e9 }).allowed).toBe(true);
  });
});

describe('ResourceMonitor + ResourceQuota (IF-008 resources)', () => {
  it('samples RAM + CPU (real host values)', () => {
    const monitor = new ResourceMonitor({ now: () => 1234 });
    const snap = monitor.sample();
    expect(snap.at).toBe(1234);
    expect(snap.memory.total).toBeGreaterThan(0);
    expect(snap.memory.used + snap.memory.free).toBe(snap.memory.total);
    expect(snap.cpu.cores).toBeGreaterThan(0);
    expect(snap.cpu.loadAvg).toHaveLength(3);
    expect(snap.storage).toBeUndefined();
    expect(snap.gpu).toBeUndefined();
  });

  it('includes injected storage + GPU samplers', () => {
    const monitor = new ResourceMonitor({
      storage: () => ({ total: 1000, free: 400 }),
      gpu: () => ({ name: 'M1', totalVramBytes: 16, freeVramBytes: 8 }),
    });
    const snap = monitor.sample();
    expect(snap.storage).toEqual({ total: 1000, free: 400, used: 600 });
    expect(snap.gpu?.name).toBe('M1');
  });

  it('flags a snapshot that exceeds resource limits', () => {
    const quota = new ResourceQuota({ maxMemoryBytes: 100 });
    const snap: ResourceSnapshot = {
      at: 0,
      memory: { total: 1000, free: 100, used: 900 },
      cpu: { cores: 8, loadAvg: [1, 1, 1] },
    };
    const check = quota.check(snap);
    expect(check.ok).toBe(false);
    expect(check.reasons[0]).toContain('memory');
  });

  it('passes a snapshot within resource limits', () => {
    const quota = new ResourceQuota({ maxMemoryBytes: 1000 });
    const snap: ResourceSnapshot = {
      at: 0,
      memory: { total: 1000, free: 500, used: 500 },
      cpu: { cores: 8, loadAvg: [0.5, 0.5, 0.5] },
    };
    expect(quota.check(snap).ok).toBe(true);
  });
});

describe('CostManager (IF-008)', () => {
  let dir: string;
  let audit: AuditLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-if008-'));
    audit = new AuditLog({ dir: join(dir, 'audit'), actor: 'test-agent' });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const prices = { 'claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 } };

  it('checkCall projects cost without consuming the budget', () => {
    const mgr = new CostManager({ prices, limits: { maxCostUsd: 1 } });
    const check = mgr.checkCall({ provider: 'anthropic', model: 'claude-x', inputTokens: 100_000, outputTokens: 0 });
    expect(check.costUsd).toBeCloseTo(0.3, 9);
    expect(check.allowed).toBe(true);
    // Not consumed.
    expect(mgr.budget.usage().costUsd).toBe(0);
    expect(mgr.totalCostUsd()).toBe(0);
  });

  it('recordCall attributes cost and consumes the budget', () => {
    const mgr = new CostManager({ prices, limits: { maxCostUsd: 1 } });
    const rec = mgr.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100_000,
      outputTokens: 0,
      attribution: { user: 'alice', agent: 'agent-1' },
    });
    expect(rec.costUsd).toBeCloseTo(0.3, 9);
    expect(mgr.totalCostUsd()).toBeCloseTo(0.3, 9);
    expect(mgr.budget.usage().costUsd).toBeCloseTo(0.3, 9);
    expect(mgr.ledger.attribution().find((a) => a.user === 'alice')?.costUsd).toBeCloseTo(0.3, 9);
  });

  it('records a spending.breach in the audit log when a limit is crossed', () => {
    const mgr = new CostManager({ prices, limits: { maxCostUsd: 0.1 }, audit });
    // This single call costs $0.30 > $0.10 limit.
    mgr.recordCall({ provider: 'anthropic', model: 'claude-x', inputTokens: 100_000, outputTokens: 0 });
    const [entry] = audit.query({ action: 'spending.breach' });
    expect(entry).toBeDefined();
    expect(entry?.outcome).toBe('breached');
    expect(entry?.target).toBe('claude-x');
    expect(entry?.context?.reasons).toHaveLength(1);
  });

  it('does NOT record a breach when within limits', () => {
    const mgr = new CostManager({ prices, limits: { maxCostUsd: 1 }, audit });
    mgr.recordCall({ provider: 'anthropic', model: 'claude-x', inputTokens: 10_000, outputTokens: 0 });
    expect(audit.query({ action: 'spending.breach' })).toHaveLength(0);
  });

  it('offline / local-model operation is unaffected (cost 0, within quota)', () => {
    const mgr = new CostManager({ prices, limits: { maxCostUsd: 0.001 } });
    const rec = mgr.recordCall({ provider: 'ollama', model: 'llama-3-local', inputTokens: 1000, outputTokens: 1000 });
    expect(rec.costUsd).toBe(0);
    expect(mgr.budget.isExhausted()).toBe(false);
  });

  it('checkCall fails closed when the call would exceed the budget', () => {
    const mgr = new CostManager({ prices, limits: { maxCostUsd: 0.1 } });
    const check = mgr.checkCall({ provider: 'anthropic', model: 'claude-x', inputTokens: 100_000, outputTokens: 0 });
    expect(check.allowed).toBe(false);
    expect(check.reasons[0]).toContain('cost');
  });

  it('sampleResources + checkResources work end to end', () => {
    const mgr = new CostManager({ resourceLimits: { maxMemoryBytes: 1 } });
    const snap = mgr.sampleResources();
    const check = mgr.checkResources(snap);
    // Real RAM used is far above 1 byte, so this must flag a breach.
    expect(check.ok).toBe(false);
    expect(check.reasons[0]).toContain('memory');
  });
});
