/**
 * UAS — Resource & cost management barrel (IF-008 + IN-016).
 *
 * Re-exports the building blocks so consumers can import from the directory:
 * the cost ledger (attribution), the budget (quotas), the resource monitor,
 * the `CostManager` (the IF-008 composite), and the `CostEngine` +
 * `SpendingLimits` (the IN-016 cost optimization engine).
 */
export {
  CostLedger,
  costForModel,
  type Attribution,
  type CostRecord,
  type PriceTable,
  type Totals,
  type AttributionTotals,
} from './cost-ledger.js';
export { ResourceBudget, type BudgetLimits, type BudgetAmount, type BudgetUsage, type BudgetCheck } from './budget.js';
export {
  ResourceMonitor,
  ResourceQuota,
  type ResourceUsage,
  type CpuUsage,
  type GpuUsage,
  type ResourceSnapshot,
  type StorageSampler,
  type GpuSampler,
  type ResourceQuotaLimits,
  type ResourceQuotaCheck,
} from './resource-monitor.js';
export { CostManager, type CallEstimate, type CallCheck, type CostManagerOptions } from './cost-manager.js';
export {
  CostEngine,
  SpendingLimits,
  type SpendScope,
  type LimitMode,
  type SpendingLimit,
  type ScopedCheck,
  type CostCheck,
  type ModelSpend,
  type SavingsReport,
  type CostEngineOptions,
} from './cost-engine.js';
