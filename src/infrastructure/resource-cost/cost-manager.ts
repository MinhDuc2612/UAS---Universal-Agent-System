/**
 * UAS — Resource & cost manager (IF-008).
 *
 * The single object the runtime wires in to manage resources and cost:
 *
 * - **Cost attribution** — a `CostLedger` records every model call's cost +
 *   tokens, attributed per user/project/agent/model (reuses the IN-007 router
 *   price shape; can ingest a `ModelRouter.costs` directly).
 * - **Quota enforcement** — a `ResourceBudget` tracks consumed cost/tokens/calls
 *   against optional limits. `checkCall` projects a prospective call and
 *   `recordCall` consumes it; a crossed limit is recorded as a `spending.breach`
 *   in the SG-012 audit log (fail-closed: the caller should block the call).
 * - **Resource monitoring** — a `ResourceMonitor` samples RAM/CPU/storage/GPU
 *   and a `ResourceQuota` flags a snapshot that exceeds limits.
 *
 * Local-first: pure in-memory accounting + local `node:os` sampling, no network
 * and no external service. Offline / local-model operation is unaffected (a
 * local model costs `0` and is always within quota by default).
 *
 * This is the P0 spine of the Cost Optimization subsystem. IN-016 (cost
 * optimization engine) and SG-010 (enforced spending limits) build on top of
 * this manager.
 */
import type { UasId } from '../../types/index.js';
import type { ModelPrice, ModelRouter } from '../../intelligence/providers/router.js';
import type { AuditLog } from '../../security/audit-log.js';
import { CostLedger, costForModel, type Attribution, type CostRecord } from './cost-ledger.js';
import { ResourceBudget, type BudgetAmount, type BudgetCheck, type BudgetLimits, type BudgetUsage } from './budget.js';
import {
  ResourceMonitor,
  ResourceQuota,
  type GpuSampler,
  type ResourceQuotaCheck,
  type ResourceQuotaLimits,
  type ResourceSnapshot,
  type StorageSampler,
} from './resource-monitor.js';

/** A prospective model call, used to check against the budget. */
export interface CallEstimate {
  readonly provider: UasId;
  readonly model: UasId;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly attribution?: Attribution;
}

/** The result of checking a prospective call against the budget. */
export interface CallCheck {
  readonly allowed: boolean;
  readonly reasons: readonly string[];
  /** The USD cost the call would add. */
  readonly costUsd: number;
  /** The budget usage after the call, if it were made. */
  readonly projectedUsage: BudgetUsage;
}

export interface CostManagerOptions {
  /** Per-model prices (USD per 1M tokens). Unknown models cost 0. */
  readonly prices?: Partial<Record<UasId, ModelPrice>>;
  /** The quota limits. Any field left undefined is unbounded. */
  readonly limits?: BudgetLimits;
  /** The SG-012 audit log for `spending.breach` records. */
  readonly audit?: AuditLog;
  /** Supplies storage usage to the resource monitor. */
  readonly storage?: StorageSampler;
  /** Supplies GPU usage to the resource monitor. */
  readonly gpu?: GpuSampler;
  /** The resource quota limits for `checkResources`. */
  readonly resourceLimits?: ResourceQuotaLimits;
  /** Injectable clock (defaults to `Date.now`) for deterministic tests. */
  readonly now?: () => number;
}

/**
 * Resource & cost manager (IF-008).
 */
export class CostManager {
  readonly ledger: CostLedger;
  readonly budget: ResourceBudget;
  readonly monitor: ResourceMonitor;
  private readonly resourceQuota: ResourceQuota;
  private readonly audit: AuditLog | undefined;

  constructor(options: CostManagerOptions = {}) {
    const prices = new Map<UasId, ModelPrice>();
    for (const [model, price] of Object.entries(options.prices ?? {})) {
      if (price !== undefined) prices.set(model, price);
    }
    this.ledger = new CostLedger(prices);
    this.budget = new ResourceBudget(options.limits);
    this.audit = options.audit;
    this.monitor = new ResourceMonitor({
      ...(options.storage !== undefined ? { storage: options.storage } : {}),
      ...(options.gpu !== undefined ? { gpu: options.gpu } : {}),
      ...(options.now !== undefined ? { now: options.now } : {}),
    });
    this.resourceQuota = new ResourceQuota(options.resourceLimits);
  }

  /** Set/override the price for a model (delegates to the ledger). */
  setPrice(model: UasId, price: ModelPrice): this {
    this.ledger.setPrice(model, price);
    return this;
  }

  /**
   * Check a prospective call against the budget without consuming it.
   * Fail-closed: any limit the call would cross → `allowed: false`.
   */
  checkCall(call: CallEstimate): CallCheck {
    const costUsd = costForModel(this.ledger.priceTable, call.model, call);
    const amount: BudgetAmount = {
      costUsd,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      calls: 1,
    };
    const check: BudgetCheck = this.budget.check(amount);
    const projected = {
      costUsd: this.budget.usage().costUsd + costUsd,
      inputTokens: this.budget.usage().inputTokens + call.inputTokens,
      outputTokens: this.budget.usage().outputTokens + call.outputTokens,
      totalTokens: this.budget.usage().totalTokens + call.inputTokens + call.outputTokens,
      calls: this.budget.usage().calls + 1,
    };
    return { allowed: check.allowed, reasons: check.reasons, costUsd, projectedUsage: projected };
  }

  /**
   * Record a completed call: attribute its cost to the ledger and consume it
   * from the budget. If the consumption crosses a limit, a `spending.breach`
   * is recorded in the SG-012 audit log. Returns the stored cost record.
   */
  recordCall(call: CallEstimate): CostRecord {
    const record = this.ledger.record({
      provider: call.provider,
      model: call.model,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      ...(call.attribution !== undefined ? { attribution: call.attribution } : {}),
    });
    const check = this.budget.consume({
      costUsd: record.costUsd,
      inputTokens: call.inputTokens,
      outputTokens: call.outputTokens,
      calls: 1,
    });
    if (!check.allowed) {
      this.audit?.recordAction('spending.breach', {
        ...(call.attribution?.agent !== undefined ? { actor: call.attribution.agent } : {}),
        target: call.model,
        outcome: 'breached',
        context: {
          reasons: [...check.reasons],
          costUsd: record.costUsd,
          usage: check.usage,
        },
      });
    }
    return record;
  }

  /** Ingest every cost entry from an IN-007 `ModelRouter` (no budget consume). */
  ingestRouter(router: ModelRouter, attribution: Attribution = {}): number {
    return this.ledger.ingestRouter(router, attribution);
  }

  /** Sample the current machine resources. */
  sampleResources(): ResourceSnapshot {
    return this.monitor.sample();
  }

  /** Check a resource snapshot against the resource quota limits. */
  checkResources(snapshot: ResourceSnapshot = this.sampleResources()): ResourceQuotaCheck {
    return this.resourceQuota.check(snapshot);
  }

  /** Total tracked cost in USD. */
  totalCostUsd(): number {
    return this.ledger.totalCostUsd();
  }
}
