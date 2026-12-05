/**
 * UAS — Cost optimization engine unit tests (IN-016).
 *
 * Verifies:
 * - Scoped spending limits: a `task`-level limit blocks an over-limit call;
 *   a `user`-level limit aggregates across that user's tasks; a `team`-level
 *   limit aggregates across the team's users.
 * - Escalation: a limit in `escalate` mode allows the call but flags it.
 * - Cost attribution: delegated to the IF-008 `CostLedger` (per
 *   user/project/agent/model).
 * - Breach audit: a crossed `block` limit records a `spending.breach` in the
 *   SG-012 audit log (with the scope in the context).
 * - Savings report (P1): per-model spend + potential saving from routing to
 *   the cheapest priced model.
 * - Offline / local-model operation is unaffected (a local model costs `0`
 *   and never exhausts a cost limit).
 *
 * NO network, NO live keys.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog } from '../../src/security/audit-log.js';
import { CostEngine, SpendingLimits } from '../../src/infrastructure/resource-cost/index.js';

describe('SpendingLimits (IN-016 scoped limits)', () => {
  it('tracks consumption per (scope, key) independently', () => {
    const limits = new SpendingLimits([
      { scope: 'task', key: 't1', limits: { maxCostUsd: 1 } },
      { scope: 'task', key: 't2', limits: { maxCostUsd: 1 } },
    ]);
    limits.consume('task', 't1', { costUsd: 0.6, calls: 1 });
    limits.consume('task', 't2', { costUsd: 0.6, calls: 1 });
    // Each scope is at 0.6, within its 1.0 limit.
    expect(limits.isExhausted('task', 't1')).toBe(false);
    expect(limits.isExhausted('task', 't2')).toBe(false);
    const summary = limits.summary();
    expect(summary).toHaveLength(2);
    expect(summary[0]?.usage.costUsd).toBeCloseTo(0.6, 9);
  });

  it('isExhausted is true once a limit is crossed', () => {
    const limits = new SpendingLimits([{ scope: 'task', key: 't1', limits: { maxCostUsd: 1 } }]);
    limits.consume('task', 't1', { costUsd: 0.8, calls: 1 });
    expect(limits.isExhausted('task', 't1')).toBe(false);
    limits.consume('task', 't1', { costUsd: 0.8, calls: 1 });
    expect(limits.isExhausted('task', 't1')).toBe(true);
  });

  it('applicable derives task/user/team limits from attribution', () => {
    const limits = new SpendingLimits([
      { scope: 'task', key: 't1', limits: { maxCostUsd: 1 } },
      { scope: 'user', key: 'alice', limits: { maxCostUsd: 10 } },
      { scope: 'team', key: 'eng', limits: { maxCostUsd: 100 } },
    ]);
    const applicable = limits.applicable({ task: 't1', user: 'alice', team: 'eng' });
    expect(applicable.map((l) => l.scope)).toEqual(['task', 'user', 'team']);
    // A call with only a user gets only the user limit.
    const userOnly = limits.applicable({ user: 'alice' });
    expect(userOnly.map((l) => l.scope)).toEqual(['user']);
  });
});

describe('CostEngine (IN-016 cost optimization engine)', () => {
  let dir: string;
  let audit: AuditLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-in016-'));
    audit = new AuditLog({ dir });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  const prices = {
    'claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 },
    'gpt-y': { inputPerMTokens: 0.15, outputPerMTokens: 0.6 },
  };

  it('a task-level limit blocks an over-limit call', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'task', key: 't1', limits: { maxCostUsd: 0.01 } }],
      audit,
    });
    // A call costing ~0.018 USD exceeds the 0.01 task limit.
    const check = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1_000,
      outputTokens: 1_000,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(check.allowed).toBe(false);
    expect(check.reasons.some((r) => r.includes('[task:t1]'))).toBe(true);
    // A cheaper call within the limit is allowed.
    const ok = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(ok.allowed).toBe(true);
  });

  it("a user-level limit aggregates across that user's tasks", () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'user', key: 'alice', limits: { maxCostUsd: 0.01 } }],
      audit,
    });
    // Two calls on different tasks, same user. Each ~0.006 USD; together ~0.012 > 0.01.
    const c1 = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 2_000,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(c1.allowed).toBe(true);
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 2_000,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    // Second task, same user: the aggregate now exceeds the user limit.
    const c2 = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 2_000,
      outputTokens: 0,
      task: 't2',
      attribution: { user: 'alice' },
    });
    expect(c2.allowed).toBe(false);
    expect(c2.reasons.some((r) => r.includes('[user:alice]'))).toBe(true);
  });

  it("a team-level limit aggregates across the team's users", () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'team', key: 'eng', limits: { maxCostUsd: 0.01 } }],
      audit,
    });
    const call = (user: string, task: string) => ({
      provider: 'anthropic' as const,
      model: 'claude-x' as const,
      inputTokens: 2_000,
      outputTokens: 0,
      task,
      team: 'eng',
      attribution: { user },
    });
    expect(engine.checkCall(call('alice', 't1')).allowed).toBe(true);
    engine.recordCall(call('alice', 't1'));
    // A second user on the same team pushes the aggregate over the limit.
    const c2 = engine.checkCall(call('bob', 't9'));
    expect(c2.allowed).toBe(false);
    expect(c2.reasons.some((r) => r.includes('[team:eng]'))).toBe(true);
  });

  it('an escalate-mode limit allows the call but flags it', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'task', key: 't1', limits: { maxCostUsd: 0.01 }, mode: 'escalate' }],
      audit,
    });
    const check = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1_000,
      outputTokens: 1_000,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(check.allowed).toBe(true);
    expect(check.escalated).toBe(true);
  });

  it('attributes cost per user/project/agent/model (delegates to the ledger)', () => {
    const engine = new CostEngine({ manager: { prices }, audit });
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1_000,
      outputTokens: 500,
      attribution: { user: 'alice', project: 'proj-a', agent: 'agent-1' },
    });
    engine.recordCall({
      provider: 'openai',
      model: 'gpt-y',
      inputTokens: 2_000,
      outputTokens: 0,
      attribution: { user: 'bob', project: 'proj-b', agent: 'agent-2' },
    });
    const attrs = engine.manager.ledger.attribution();
    expect(attrs).toHaveLength(2);
    const alice = attrs.find((a) => a.user === 'alice');
    expect(alice?.costUsd).toBeCloseTo((1_000 * 3 + 500 * 15) / 1_000_000, 9);
    const byModel = engine.manager.ledger.byModel();
    expect(byModel).toHaveLength(2);
  });

  it('records a spending.breach in the SG-012 audit log when a block limit is crossed', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'task', key: 't1', limits: { maxCostUsd: 0.005 } }],
      audit,
    });
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1_000,
      outputTokens: 1_000,
      task: 't1',
      attribution: { user: 'alice', agent: 'agent-1' },
    });
    const breaches = audit.query({ action: 'spending.breach' });
    expect(breaches).toHaveLength(1);
    expect(breaches[0]?.context?.scope).toBe('task');
    expect(breaches[0]?.context?.key).toBe('t1');
    expect(breaches[0]?.outcome).toBe('breached');
  });

  it('does not record a scoped breach for an escalate-mode limit', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'task', key: 't1', limits: { maxCostUsd: 0.005 }, mode: 'escalate' }],
      audit,
    });
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1_000,
      outputTokens: 1_000,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(audit.query({ action: 'spending.breach' })).toHaveLength(0);
  });

  it('a quota (maxCalls) limit blocks an over-quota call (SG-010 subscription usage)', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'task', key: 't1', limits: { maxCalls: 2 } }],
      audit,
    });
    // First two calls are within the 2-call quota.
    expect(
      engine.checkCall({
        provider: 'anthropic',
        model: 'claude-x',
        inputTokens: 100,
        outputTokens: 0,
        task: 't1',
        attribution: { user: 'alice' },
      }).allowed
    ).toBe(true);
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(
      engine.checkCall({
        provider: 'anthropic',
        model: 'claude-x',
        inputTokens: 100,
        outputTokens: 0,
        task: 't1',
        attribution: { user: 'alice' },
      }).allowed
    ).toBe(true);
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    // Third call exceeds the 2-call quota → blocked.
    const c3 = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(c3.allowed).toBe(false);
    expect(c3.reasons.some((r) => r.includes('[task:t1]') && r.includes('calls'))).toBe(true);
  });

  it('a user-level quota (maxCalls) limit aggregates across tasks (SG-010)', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'user', key: 'alice', limits: { maxCalls: 2 } }],
      audit,
    });
    // Two calls on different tasks, same user — within the 2-call user quota.
    expect(
      engine.checkCall({
        provider: 'anthropic',
        model: 'claude-x',
        inputTokens: 100,
        outputTokens: 0,
        task: 't1',
        attribution: { user: 'alice' },
      }).allowed
    ).toBe(true);
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(
      engine.checkCall({
        provider: 'anthropic',
        model: 'claude-x',
        inputTokens: 100,
        outputTokens: 0,
        task: 't2',
        attribution: { user: 'alice' },
      }).allowed
    ).toBe(true);
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't2',
      attribution: { user: 'alice' },
    });
    // Third call (any task) exceeds the user quota → blocked.
    const c3 = engine.checkCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 100,
      outputTokens: 0,
      task: 't3',
      attribution: { user: 'alice' },
    });
    expect(c3.allowed).toBe(false);
    expect(c3.reasons.some((r) => r.includes('[user:alice]') && r.includes('calls'))).toBe(true);
  });

  it('offline / local-model operation is unaffected (a local model costs 0)', () => {
    const engine = new CostEngine({
      manager: { prices },
      limits: [{ scope: 'task', key: 't1', limits: { maxCostUsd: 0 } }],
      audit,
    });
    // A local model has no price → cost 0 → within even a 0 limit.
    const check = engine.checkCall({
      provider: 'ollama',
      model: 'llama-3-local',
      inputTokens: 100_000,
      outputTokens: 100_000,
      task: 't1',
      attribution: { user: 'alice' },
    });
    expect(check.costUsd).toBe(0);
    expect(check.allowed).toBe(true);
  });

  it('produces a P1 savings report with per-model spend + potential saving', () => {
    const engine = new CostEngine({ manager: { prices }, audit });
    // Spend on the expensive model.
    engine.recordCall({
      provider: 'anthropic',
      model: 'claude-x',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      attribution: { user: 'alice' },
    });
    const report = engine.savingsReport();
    expect(report.totalCostUsd).toBeCloseTo(18, 6);
    expect(report.byModel).toHaveLength(1);
    expect(report.cheapestModel?.model).toBe('gpt-y');
    // Routing the same tokens to gpt-y would cost (1M*0.15 + 1M*0.6)/1M = 0.75.
    expect(report.potentialSavingUsd).toBeCloseTo(18 - 0.75, 6);
  });

  it('savings report is 0 when no model is priced', () => {
    const engine = new CostEngine({ audit });
    engine.recordCall({
      provider: 'ollama',
      model: 'llama-3-local',
      inputTokens: 1_000,
      outputTokens: 1_000,
      attribution: { user: 'alice' },
    });
    const report = engine.savingsReport();
    expect(report.totalCostUsd).toBe(0);
    expect(report.potentialSavingUsd).toBe(0);
    expect(report.cheapestModel).toBeUndefined();
  });
});
