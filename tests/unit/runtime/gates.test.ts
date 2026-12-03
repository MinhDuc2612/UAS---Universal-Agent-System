/**
 * UAS — Gated loops tests (RT-007).
 */
import { describe, expect, it } from 'vitest';
import { gate } from '../../../src/runtime/orchestration/gates.js';
import type { GateApprover, GateDecision, StageRecord } from '../../../src/runtime/orchestration/types.js';

describe('gate (RT-007)', () => {
  it('approves when the approver returns approve', async () => {
    const result = await gate({
      name: 'plan',
      proposal: 'do the thing',
      approver: async (): Promise<GateDecision> => 'approve',
    });
    expect(result.ok).toBe(true);
    expect(result.decision).toBe('approve');
    expect(result.proposal).toBe('do the thing');
  });

  it('rejects when the approver returns reject', async () => {
    const result = await gate({
      name: 'commit',
      proposal: 'commit it',
      approver: async (): Promise<GateDecision> => 'reject',
    });
    expect(result.ok).toBe(false);
    expect(result.decision).toBe('reject');
  });

  it('supports a synchronous approver', async () => {
    const result = await gate({
      name: 'review',
      proposal: 'review',
      approver: (): GateDecision => 'approve',
    });
    expect(result.ok).toBe(true);
  });

  it('fails closed when there is no approver', async () => {
    const result = await gate({ name: 'plan', proposal: 'x' });
    expect(result.ok).toBe(false);
    expect(result.decision).toBe('reject');
    expect(result.error).toContain('no approver');
  });

  it('fails closed when the approver throws', async () => {
    const result = await gate({
      name: 'plan',
      proposal: 'x',
      approver: async (): Promise<never> => {
        throw new Error('approver crashed');
      },
    });
    expect(result.ok).toBe(false);
    expect(result.decision).toBe('reject');
    expect(result.error).toContain('approver crashed');
  });

  it('fails closed on an invalid approver return value', async () => {
    const result = await gate({
      name: 'plan',
      proposal: 'x',
      // An invalid decision value at runtime — the gate must fail closed.
      approver: (async () => 'maybe') as unknown as GateApprover,
    });
    expect(result.ok).toBe(false);
    expect(result.decision).toBe('reject');
  });

  it('resolves a function proposal from prior stage records', async () => {
    const prior: StageRecord[] = [
      {
        stageId: 'plan',
        kind: 'fanOut',
        result: {
          ok: true,
          results: [{ ok: true, output: 'PLAN-OUTPUT' }],
        },
      },
    ];
    const result = await gate({
      name: 'review',
      proposal: (records) => {
        const fan = records.find((r) => r.kind === 'fanOut');
        if (fan !== undefined && 'results' in fan.result) return fan.result.results[0]?.output ?? '';
        return '';
      },
      approver: async (info): Promise<GateDecision> => {
        // The approver sees the resolved proposal.
        expect(info.proposal).toBe('PLAN-OUTPUT');
        return 'approve';
      },
      prior,
    });
    expect(result.ok).toBe(true);
    expect(result.proposal).toBe('PLAN-OUTPUT');
  });
});
