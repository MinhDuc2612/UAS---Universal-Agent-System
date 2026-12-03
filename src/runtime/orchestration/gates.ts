/**
 * UAS — Gated loops (RT-007).
 *
 * A gate pauses the orchestration pipeline and asks an approver to approve or
 * reject a proposal (e.g. Plan → Review → Commit). Gates fail closed: if the
 * approver is absent, throws, or returns an invalid value, the gate is treated
 * as `reject` and the run stops. This is the interactive-approval boundary —
 * autonomous fan-out runs freely *between* gates, but never past an unapproved
 * gate.
 */
import type { GateApprover, GateDecision, GateInfo, GateResult, StageRecord } from './types.js';

export interface GateOptions {
  /** The gate's stage name (e.g. `plan`, `review`, `commit`). */
  readonly name: string;
  /**
   * The proposal to present. A static string, or a function of the prior
   * stage records (e.g. the Plan output feeding the Review gate).
   */
  readonly proposal: string | ((prior: readonly StageRecord[]) => string);
  /**
   * The approver. When omitted, the gate fails closed (rejects).
   */
  readonly approver?: GateApprover;
  /** The completed stage records so far (used to resolve the proposal). */
  readonly prior?: readonly StageRecord[];
}

/**
 * Resolve the proposal to a string. A function proposal receives the prior
 * stage records. An invalid (non-string) resolved value fails closed.
 */
function resolveProposal(
  proposal: string | ((prior: readonly StageRecord[]) => string),
  prior: readonly StageRecord[]
): string {
  if (typeof proposal === 'function') {
    const resolved = proposal(prior);
    return typeof resolved === 'string' ? resolved : '';
  }
  return proposal;
}

/**
 * Run a single gate: resolve the proposal, ask the approver, and return the
 * decision. Fails closed on any approver problem (RT-007).
 */
export async function gate(options: GateOptions): Promise<GateResult> {
  const prior = options.prior ?? [];
  const proposal = resolveProposal(options.proposal, prior);
  const info: GateInfo = { name: options.name, proposal };

  if (options.approver === undefined) {
    return { ok: false, decision: 'reject', proposal, error: `Gate "${options.name}": no approver (fail closed)` };
  }

  let decision: GateDecision;
  try {
    const raw = await options.approver(info);
    decision = raw === 'approve' || raw === 'reject' ? raw : 'reject';
  } catch (err) {
    return { ok: false, decision: 'reject', proposal, error: `Gate "${options.name}" threw: ${String(err)}` };
  }

  if (decision === 'reject') {
    return { ok: false, decision: 'reject', proposal };
  }
  return { ok: true, decision: 'approve', proposal };
}
