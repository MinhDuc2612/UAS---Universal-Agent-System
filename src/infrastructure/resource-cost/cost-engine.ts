/**
 * UAS — Cost optimization engine (IN-016).
 *
 * The P0 enforcement + reporting layer on top of the IF-008 `CostManager`. It
 * adds what the flat `CostManager` budget does not have:
 *
 * - **Scoped spending limits** — per **task / user / team** via
 *   `SpendingLimits`. A `task` scope is the finest grain; a `user` scope
 *   aggregates across that user's tasks; a `team` scope aggregates across the
 *   team's users. This is the "user-level aggregates across tasks" and
 *   "team-level aggregates across users" acceptance criteria.
 * - **Escalation** — a limit may be configured `block` (fail-closed: over-limit
 *   calls are refused) or `escalate` (the call is allowed but flagged for
 *   approval), per the IN-016 "over-limit calls blocked or escalated"
 *   acceptance criterion.
 * - **Cost attribution** — delegated to the IF-008 `CostLedger` (per
 *   user/project/agent/model), so the engine and the ledger stay in lockstep.
 * - **Savings reports (P1)** — `savingsReport()` surfaces per-model spend and
 *   the potential saving from routing each model to the cheapest priced model.
 *
 * Local-first: pure in-memory accounting, no network, no external service.
 * Offline / local-model operation is unaffected (a local model costs `0` and
 * never exhausts a cost limit).
 *
 * `CostEngine` composes a `CostManager` (global quota + attribution +
 * resource monitoring) with a `SpendingLimits` (scoped enforcement). A scoped
 * breach is recorded as a `spending.breach` in the SG-012 audit log (with the
 * scope in the context); a global breach is recorded by the `CostManager`.
 */
import type { UasId } from '../../types/index.js';
import type { ModelPrice } from '../../intelligence/providers/router.js';
import type { AuditLog } from '../../security/audit-log.js';
import { costForModel, type CostRecord } from './cost-ledger.js';
import { ResourceBudget, type BudgetLimits } from './budget.js';
import { CostManager, type CallCheck, type CallEstimate, type CostManagerOptions } from './cost-manager.js';
import type { ResourceQuotaCheck, ResourceSnapshot } from './resource-monitor.js';

/** The spend scopes a limit can be set at (IN-016 / SG-010). */
export type SpendScope = 'task' | 'user' | 'team';

/** What happens when a scoped limit is crossed. */
export type LimitMode = 'block' | 'escalate';

/** A scoped spending limit. */
export interface SpendingLimit {
  /** The scope this limit applies to. */
  readonly scope: SpendScope;
  /** The scope key (task id / user id / team id). */
  readonly key: string;
  /** The quota limits. Any field left undefined is unbounded. */
  readonly limits: BudgetLimits;
  /** `block` (default) refuses over-limit calls; `escalate` allows + flags. */
  readonly mode?: LimitMode;
}

/** The result of checking a call against one scoped limit. */
export interface ScopedCheck {
  readonly scope: SpendScope;
  readonly key: string;
  readonly mode: LimitMode;
  /** The configured limits for this scope. */
  readonly limits: BudgetLimits;
  /** The scoped usage after the call, if it were made. */
  readonly usage: { readonly costUsd: number; readonly calls: number };
  /** `true` when the call fits within this scope's limits. */
  readonly withinLimit: boolean;
  /** One reason per crossed limit (empty when within limit). */
  readonly reasons: readonly string[];
}

/** The result of checking a call against all limits (scoped + global). */
export interface CostCheck {
  /** `true` when the call is allowed everywhere (scoped + global). */
  readonly allowed: boolean;
  /** `true` when some limit is in `escalate` mode and would be crossed. */
  readonly escalated: boolean;
  /** The USD cost the call would add. */
  readonly costUsd: number;
  /** The scoped checks (one per matching limit). */
  readonly scopes: readonly ScopedCheck[];
  /** The global (CostManager) check. */
  readonly global: CallCheck;
  /** Human-readable reasons the call is not allowed (empty when allowed). */
  readonly reasons: readonly string[];
}

/** Per-model spend, from the IF-008 ledger. */
export interface ModelSpend {
  readonly model: UasId;
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

/** A P1 savings report (IN-016). */
export interface SavingsReport {
  readonly totalCostUsd: number;
  readonly totalCalls: number;
  readonly byModel: readonly ModelSpend[];
  /** The cheapest priced model and its price, when any model is priced. */
  readonly cheapestModel?: { readonly model: UasId; readonly price: ModelPrice };
  /**
   * Potential saving (USD) from routing every call to the cheapest priced
   * model. `0` when no model is priced.
   */
  readonly potentialSavingUsd: number;
}

/**
 * Scoped spending limits (IN-016 / SG-010). Tracks consumed cost + calls per
 * (scope, key) and enforces a per-scope quota.
 */
export class SpendingLimits {
  private readonly limits = new Map<string, SpendingLimit>();
  private readonly budgets = new Map<string, ResourceBudget>();

  constructor(initial: readonly SpendingLimit[] = []) {
    for (const l of initial) this.add(l);
  }

  private static keyOf(scope: SpendScope, key: string): string {
    return `${scope}:${key}`;
  }

  /** Add or update a scoped limit. */
  add(limit: SpendingLimit): this {
    const k = SpendingLimits.keyOf(limit.scope, limit.key);
    this.limits.set(k, limit);
    if (!this.budgets.has(k)) {
      this.budgets.set(k, new ResourceBudget(limit.limits));
    }
    return this;
  }

  /** The configured limits. */
  get all(): readonly SpendingLimit[] {
    return [...this.limits.values()];
  }

  /** The limit for a (scope, key), if any. */
  get(scope: SpendScope, key: string): SpendingLimit | undefined {
    return this.limits.get(SpendingLimits.keyOf(scope, key));
  }

  /**
   * The limits that apply to a call, derived from its attribution: a `task`
   * limit (when the call has a task id), a `user` limit (when it has a user),
   * and a `team` limit (when it has a team).
   */
  applicable(attribution: { readonly task?: string; readonly user?: string; readonly team?: string }): SpendingLimit[] {
    const out: SpendingLimit[] = [];
    if (attribution.task !== undefined) {
      const l = this.get('task', attribution.task);
      if (l) out.push(l);
    }
    if (attribution.user !== undefined) {
      const l = this.get('user', attribution.user);
      if (l) out.push(l);
    }
    if (attribution.team !== undefined) {
      const l = this.get('team', attribution.team);
      if (l) out.push(l);
    }
    return out;
  }

  /**
   * Check a prospective amount against one scoped limit without consuming it.
   */
  check(
    scope: SpendScope,
    key: string,
    amount: { readonly costUsd: number; readonly calls: number }
  ): ScopedCheck | undefined {
    const limit = this.get(scope, key);
    if (!limit) return undefined;
    const budget = this.budgets.get(SpendingLimits.keyOf(scope, key))!;
    const check = budget.check({ costUsd: amount.costUsd, calls: amount.calls });
    const usage = budget.usage();
    return {
      scope,
      key,
      mode: limit.mode ?? 'block',
      limits: limit.limits,
      usage: { costUsd: usage.costUsd + amount.costUsd, calls: usage.calls + amount.calls },
      withinLimit: check.allowed,
      reasons: check.reasons,
    };
  }

  /** Consume an amount from one scoped limit and return the resulting check. */
  consume(
    scope: SpendScope,
    key: string,
    amount: { readonly costUsd: number; readonly calls: number }
  ): ScopedCheck | undefined {
    const limit = this.get(scope, key);
    if (!limit) return undefined;
    const budget = this.budgets.get(SpendingLimits.keyOf(scope, key))!;
    budget.consume({ costUsd: amount.costUsd, calls: amount.calls });
    const usage = budget.usage();
    const check = budget.check();
    return {
      scope,
      key,
      mode: limit.mode ?? 'block',
      limits: limit.limits,
      usage: { costUsd: usage.costUsd, calls: usage.calls },
      withinLimit: check.allowed,
      reasons: check.reasons,
    };
  }

  /** `true` when a scoped limit is already exhausted (no more calls fit). */
  isExhausted(scope: SpendScope, key: string): boolean {
    const limit = this.get(scope, key);
    if (!limit) return false;
    const budget = this.budgets.get(SpendingLimits.keyOf(scope, key))!;
    return budget.isExhausted();
  }

  /** All scopes with their current usage and limits. */
  summary(): Array<{
    readonly scope: SpendScope;
    readonly key: string;
    readonly usage: { readonly costUsd: number; readonly calls: number };
    readonly limits: BudgetLimits;
  }> {
    const out: Array<{
      readonly scope: SpendScope;
      readonly key: string;
      readonly usage: { readonly costUsd: number; readonly calls: number };
      readonly limits: BudgetLimits;
    }> = [];
    for (const limit of this.limits.values()) {
      const budget = this.budgets.get(SpendingLimits.keyOf(limit.scope, limit.key))!;
      const usage = budget.usage();
      out.push({
        scope: limit.scope,
        key: limit.key,
        usage: { costUsd: usage.costUsd, calls: usage.calls },
        limits: limit.limits,
      });
    }
    return out;
  }
}

export interface CostEngineOptions {
  /** Options forwarded to the underlying `CostManager` (global quota). */
  readonly manager?: CostManagerOptions;
  /** Initial scoped spending limits (task/user/team). */
  readonly limits?: readonly SpendingLimit[];
  /** The SG-012 audit log for `spending.breach` records. */
  readonly audit?: AuditLog;
}

/**
 * Cost optimization engine (IN-016). Composes the IF-008 `CostManager` (global
 * quota + attribution + resource monitoring) with scoped `SpendingLimits`.
 */
export class CostEngine {
  readonly manager: CostManager;
  readonly limits: SpendingLimits;
  private readonly audit: AuditLog | undefined;

  constructor(options: CostEngineOptions = {}) {
    this.audit = options.audit;
    this.manager = new CostManager(options.manager ?? {});
    this.limits = new SpendingLimits(options.limits ?? []);
  }

  /** Set/override the price for a model (delegates to the manager/ledger). */
  setPrice(model: UasId, price: ModelPrice): this {
    this.manager.setPrice(model, price);
    return this;
  }

  /** Add or update a scoped spending limit. */
  addLimit(limit: SpendingLimit): this {
    this.limits.add(limit);
    return this;
  }

  /**
   * Check a prospective call against all scoped limits + the global budget
   * without consuming it. Fail-closed: any `block` limit the call would cross
   * → `allowed: false`. An `escalate` limit crossed → `allowed: true` with
   * `escalated: true` (the call is allowed but flagged for approval).
   */
  checkCall(call: CallEstimate & { readonly task?: string; readonly team?: string }): CostCheck {
    const costUsd = costForModel(this.manager.ledger.priceTable, call.model, call);
    const amount = { costUsd, calls: 1 };
    const attribution = call.attribution ?? {};

    const scopes: ScopedCheck[] = [];
    let escalated = false;
    const reasons: string[] = [];
    for (const limit of this.limits.applicable({
      ...(call.task !== undefined ? { task: call.task } : {}),
      ...(attribution.user !== undefined ? { user: attribution.user } : {}),
      ...(call.team !== undefined ? { team: call.team } : {}),
    })) {
      const sc = this.limits.check(limit.scope, limit.key, amount);
      if (!sc) continue;
      scopes.push(sc);
      if (!sc.withinLimit) {
        if (sc.mode === 'escalate') {
          escalated = true;
        } else {
          for (const r of sc.reasons) reasons.push(`[${sc.scope}:${sc.key}] ${r}`);
        }
      }
    }

    const global = this.manager.checkCall(call);
    reasons.push(...global.reasons);

    return {
      allowed: reasons.length === 0,
      escalated,
      costUsd,
      scopes,
      global,
      reasons,
    };
  }

  /**
   * Record a completed call: attribute it to the ledger, consume it from every
   * applicable scoped limit and the global budget. A crossed `block` limit is
   * recorded as a `spending.breach` in the SG-012 audit log (scoped breach); a
   * crossed global limit is recorded by the `CostManager`. Returns the stored
   * cost record.
   */
  recordCall(call: CallEstimate & { readonly task?: string; readonly team?: string }): CostRecord {
    const costUsd = costForModel(this.manager.ledger.priceTable, call.model, call);
    const amount = { costUsd, calls: 1 };
    const attribution = call.attribution ?? {};

    for (const limit of this.limits.applicable({
      ...(call.task !== undefined ? { task: call.task } : {}),
      ...(attribution.user !== undefined ? { user: attribution.user } : {}),
      ...(call.team !== undefined ? { team: call.team } : {}),
    })) {
      const sc = this.limits.consume(limit.scope, limit.key, amount);
      if (sc && !sc.withinLimit && sc.mode === 'block') {
        this.audit?.recordAction('spending.breach', {
          ...(attribution.agent !== undefined ? { actor: attribution.agent } : {}),
          target: call.model,
          outcome: 'breached',
          context: {
            scope: sc.scope,
            key: sc.key,
            reasons: [...sc.reasons],
            costUsd,
            usage: sc.usage,
          },
        });
      }
    }

    return this.manager.recordCall(call);
  }

  /** `true` when a scoped limit is already exhausted. */
  isExhausted(scope: SpendScope, key: string): boolean {
    return this.limits.isExhausted(scope, key);
  }

  /** All scoped limits with their current usage. */
  scopeSummary(): ReturnType<SpendingLimits['summary']> {
    return this.limits.summary();
  }

  /** Total tracked cost in USD (from the IF-008 ledger). */
  totalCostUsd(): number {
    return this.manager.totalCostUsd();
  }

  /** Sample the current machine resources (delegates to the manager). */
  sampleResources(): ResourceSnapshot {
    return this.manager.sampleResources();
  }

  /** Check a resource snapshot against the resource quota (delegates). */
  checkResources(snapshot: ResourceSnapshot = this.sampleResources()): ResourceQuotaCheck {
    return this.manager.checkResources(snapshot);
  }

  /**
   * P1 savings report (IN-016): per-model spend + the potential saving from
   * routing every call to the cheapest priced model.
   */
  savingsReport(): SavingsReport {
    const byModel = this.manager.ledger.byModel();
    const totalCostUsd = this.manager.totalCostUsd();
    const totalCalls = byModel.reduce((sum, m) => sum + m.calls, 0);

    let cheapestModel: { readonly model: UasId; readonly price: ModelPrice } | undefined;
    let potentialSavingUsd = 0;
    const prices = this.manager.ledger.priceTable;
    let minCost = Infinity;
    for (const [model, price] of prices) {
      const perM = price.inputPerMTokens + price.outputPerMTokens;
      if (perM < minCost) {
        minCost = perM;
        cheapestModel = { model, price };
      }
    }
    if (cheapestModel !== undefined) {
      // Potential saving = total spend − spend if every token were billed at
      // the cheapest model's price.
      let cheapestCost = 0;
      for (const m of byModel) {
        cheapestCost +=
          (m.inputTokens * cheapestModel.price.inputPerMTokens +
            m.outputTokens * cheapestModel.price.outputPerMTokens) /
          1_000_000;
      }
      potentialSavingUsd = Math.max(0, totalCostUsd - cheapestCost);
    }

    return {
      totalCostUsd,
      totalCalls,
      byModel,
      ...(cheapestModel !== undefined ? { cheapestModel } : {}),
      potentialSavingUsd,
    };
  }
}
