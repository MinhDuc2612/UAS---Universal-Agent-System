/**
 * UAS — Resource budget / quotas (IF-008, quota enforcement).
 *
 * A `ResourceBudget` tracks consumed cost + tokens + call count against a set
 * of optional limits (quotas). It is the enforcement half of IF-008:
 *
 * - `check(amount)` projects a prospective amount against the limits and
 *   reports whether it would fit (fail-closed: any limit exceeded → not
 *   allowed).
 * - `consume(amount)` records the amount as used and returns the resulting
 *   check, so the caller (the `CostManager`) can record a `spending.breach`
 *   when a limit is crossed.
 *
 * Local-first: pure in-memory arithmetic, no network, no external service.
 * Any limit left `undefined` is unbounded.
 */

/** The optional quota limits. Any field left undefined is unbounded. */
export interface BudgetLimits {
  readonly maxCostUsd?: number;
  readonly maxInputTokens?: number;
  readonly maxOutputTokens?: number;
  readonly maxTotalTokens?: number;
  readonly maxCalls?: number;
}

/** An amount of usage to check or consume. All fields optional. */
export interface BudgetAmount {
  readonly costUsd?: number;
  readonly inputTokens?: number;
  readonly outputTokens?: number;
  readonly calls?: number;
}

/** The currently-consumed usage. */
export interface BudgetUsage {
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly totalTokens: number;
  readonly calls: number;
}

/** The result of checking an amount against the limits. */
export interface BudgetCheck {
  /** `true` when no limit is exceeded (by the projected usage). */
  readonly allowed: boolean;
  /** One human-readable reason per exceeded limit (empty when allowed). */
  readonly reasons: readonly string[];
  /** The current (already-consumed) usage. */
  readonly usage: BudgetUsage;
}

/**
 * Tracks consumed cost/tokens/calls against optional quota limits (IF-008).
 */
export class ResourceBudget {
  private used: BudgetUsage = { costUsd: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, calls: 0 };

  constructor(private limitsConfig: BudgetLimits = {}) {}

  /** Swap the limits (e.g. a new org policy); usage so far is kept. */
  setLimits(limits: BudgetLimits): void {
    this.limitsConfig = limits;
  }

  /** A copy of the current consumed usage. */
  usage(): BudgetUsage {
    return { ...this.used };
  }

  /** The configured limits. */
  get limits(): BudgetLimits {
    return this.limitsConfig;
  }

  /**
   * Check whether `amount` (added to the current usage) fits within the
   * limits. Does not mutate the budget.
   */
  check(amount: BudgetAmount = {}): BudgetCheck {
    const proj: BudgetUsage = {
      costUsd: this.used.costUsd + (amount.costUsd ?? 0),
      inputTokens: this.used.inputTokens + (amount.inputTokens ?? 0),
      outputTokens: this.used.outputTokens + (amount.outputTokens ?? 0),
      totalTokens: this.used.totalTokens + (amount.inputTokens ?? 0) + (amount.outputTokens ?? 0),
      calls: this.used.calls + (amount.calls ?? 0),
    };
    const limits = this.limitsConfig;
    const reasons: string[] = [];
    if (limits.maxCostUsd !== undefined && proj.costUsd > limits.maxCostUsd) {
      reasons.push(`cost ${round6(proj.costUsd)} USD > limit ${limits.maxCostUsd} USD`);
    }
    if (limits.maxInputTokens !== undefined && proj.inputTokens > limits.maxInputTokens) {
      reasons.push(`input tokens ${proj.inputTokens} > limit ${limits.maxInputTokens}`);
    }
    if (limits.maxOutputTokens !== undefined && proj.outputTokens > limits.maxOutputTokens) {
      reasons.push(`output tokens ${proj.outputTokens} > limit ${limits.maxOutputTokens}`);
    }
    if (limits.maxTotalTokens !== undefined && proj.totalTokens > limits.maxTotalTokens) {
      reasons.push(`total tokens ${proj.totalTokens} > limit ${limits.maxTotalTokens}`);
    }
    if (limits.maxCalls !== undefined && proj.calls > limits.maxCalls) {
      reasons.push(`calls ${proj.calls} > limit ${limits.maxCalls}`);
    }
    return { allowed: reasons.length === 0, reasons, usage: this.usage() };
  }

  /** Record `amount` as consumed and return the resulting check. */
  consume(amount: BudgetAmount): BudgetCheck {
    this.used = {
      costUsd: this.used.costUsd + (amount.costUsd ?? 0),
      inputTokens: this.used.inputTokens + (amount.inputTokens ?? 0),
      outputTokens: this.used.outputTokens + (amount.outputTokens ?? 0),
      totalTokens: this.used.totalTokens + (amount.inputTokens ?? 0) + (amount.outputTokens ?? 0),
      calls: this.used.calls + (amount.calls ?? 0),
    };
    return this.check();
  }

  /** `true` when the current usage already exceeds at least one limit. */
  isExhausted(): boolean {
    return this.check().allowed === false;
  }
}

function round6(n: number): number {
  return Math.round(n * 1_000_000) / 1_000_000;
}
