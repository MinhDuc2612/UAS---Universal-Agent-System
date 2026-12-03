/**
 * UAS — Cost ledger (IF-008, cost attribution).
 *
 * The durable, in-memory record of every model call's cost and token usage,
 * attributed per **user / project / agent / model**. It reuses the IN-007
 * router's price shape (`ModelPrice`, USD per 1M tokens) so the two stay in
 * lockstep, and can ingest a `ModelRouter.costs` directly.
 *
 * Local-first: pure in-memory accounting, no network, no external service.
 * Cost for an unknown model (e.g. a local Ollama model) is `0`, matching the
 * router. This is the attribution half of IF-008; the quota half lives in
 * `budget.ts` and the resource-monitoring half in `resource-monitor.ts`.
 */
import type { UasId } from '../../types/index.js';
import type { ModelPrice, ModelRouter } from '../../intelligence/providers/router.js';

/** A per-model price table (USD per 1M tokens), keyed by model id. */
export type PriceTable = ReadonlyMap<UasId, ModelPrice>;

/** The dimensions a cost record can be attributed to. */
export interface Attribution {
  readonly user?: string;
  readonly project?: string;
  readonly agent?: string;
}

/** One recorded model call's cost + usage + attribution. */
export interface CostRecord {
  readonly provider: UasId;
  readonly model: UasId;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  /** Epoch milliseconds. */
  readonly at: number;
  readonly attribution: Attribution;
}

/** Aggregated totals for a group of records. */
export interface Totals {
  readonly calls: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
}

/** Totals for one (user, project, agent) attribution key. */
export interface AttributionTotals extends Totals {
  /** The normalized key (user|project|agent, empty segments allowed). */
  readonly key: string;
  readonly user?: string;
  readonly project?: string;
  readonly agent?: string;
  /** The distinct models charged under this key, in first-seen order. */
  readonly models: readonly UasId[];
}

/**
 * Compute the USD cost of a usage against a price table. Unknown models cost
 * `0` (the same convention as the IN-007 router).
 */
export function costForModel(
  prices: PriceTable,
  model: UasId,
  usage: { inputTokens: number; outputTokens: number }
): number {
  const price = prices.get(model);
  if (!price) return 0;
  return (usage.inputTokens * price.inputPerMTokens + usage.outputTokens * price.outputPerMTokens) / 1_000_000;
}

/**
 * In-memory cost ledger with per user/project/agent/model attribution
 * (IF-008).
 */
export class CostLedger {
  private readonly recordsList: CostRecord[] = [];
  private readonly prices: Map<UasId, ModelPrice>;

  constructor(prices: PriceTable = new Map()) {
    this.prices = new Map(prices);
  }

  /** All recorded cost records, in call order. */
  get records(): readonly CostRecord[] {
    return this.recordsList;
  }

  /** Set/override the price for a model. */
  setPrice(model: UasId, price: ModelPrice): this {
    this.prices.set(model, price);
    return this;
  }

  /** The current price table (USD per 1M tokens), keyed by model id. */
  get priceTable(): PriceTable {
    return this.prices;
  }

  /**
   * Record a model call. `costUsd` is computed from the price table when not
   * supplied. Returns the stored record.
   */
  record(input: {
    readonly provider: UasId;
    readonly model: UasId;
    readonly inputTokens: number;
    readonly outputTokens: number;
    readonly costUsd?: number;
    readonly attribution?: Attribution;
  }): CostRecord {
    const costUsd = input.costUsd ?? costForModel(this.prices, input.model, input);
    const record: CostRecord = {
      provider: input.provider,
      model: input.model,
      inputTokens: input.inputTokens,
      outputTokens: input.outputTokens,
      costUsd,
      at: Date.now(),
      attribution: input.attribution ?? {},
    };
    this.recordsList.push(record);
    return record;
  }

  /**
   * Ingest every cost entry from an IN-007 `ModelRouter`, attributing them to
   * the given key. Returns the number of entries ingested.
   */
  ingestRouter(router: ModelRouter, attribution: Attribution = {}): number {
    let n = 0;
    for (const e of router.costs) {
      this.record({
        provider: e.provider,
        model: e.model,
        inputTokens: e.inputTokens,
        outputTokens: e.outputTokens,
        costUsd: e.costUsd,
        attribution,
      });
      n += 1;
    }
    return n;
  }

  /** Total tracked cost in USD. */
  totalCostUsd(): number {
    return this.recordsList.reduce((sum, r) => sum + r.costUsd, 0);
  }

  /** Total tracked tokens (input + output). */
  totalTokens(): { readonly inputTokens: number; readonly outputTokens: number } {
    return this.recordsList.reduce(
      (acc, r) => ({ inputTokens: acc.inputTokens + r.inputTokens, outputTokens: acc.outputTokens + r.outputTokens }),
      { inputTokens: 0, outputTokens: 0 }
    );
  }

  /** Totals grouped by (user, project, agent) attribution key. */
  attribution(): AttributionTotals[] {
    interface Agg {
      user: string | undefined;
      project: string | undefined;
      agent: string | undefined;
      models: Set<UasId>;
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    }
    const map = new Map<string, Agg>();
    for (const r of this.recordsList) {
      const key = [r.attribution.user ?? '', r.attribution.project ?? '', r.attribution.agent ?? ''].join('|');
      let agg = map.get(key);
      if (!agg) {
        agg = {
          user: r.attribution.user,
          project: r.attribution.project,
          agent: r.attribution.agent,
          models: new Set(),
          calls: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0,
        };
        map.set(key, agg);
      }
      agg.models.add(r.model);
      agg.calls += 1;
      agg.inputTokens += r.inputTokens;
      agg.outputTokens += r.outputTokens;
      agg.costUsd += r.costUsd;
    }
    return [...map.entries()].map(([key, a]) => ({
      key,
      ...(a.user !== undefined ? { user: a.user } : {}),
      ...(a.project !== undefined ? { project: a.project } : {}),
      ...(a.agent !== undefined ? { agent: a.agent } : {}),
      models: [...a.models],
      calls: a.calls,
      inputTokens: a.inputTokens,
      outputTokens: a.outputTokens,
      costUsd: a.costUsd,
    }));
  }

  /** Totals grouped by model. */
  byModel(): Array<{ readonly model: UasId } & Totals> {
    interface ModelAgg {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
    }
    const map = new Map<UasId, ModelAgg>();
    for (const r of this.recordsList) {
      let t = map.get(r.model);
      if (!t) {
        t = { calls: 0, inputTokens: 0, outputTokens: 0, costUsd: 0 };
        map.set(r.model, t);
      }
      t.calls += 1;
      t.inputTokens += r.inputTokens;
      t.outputTokens += r.outputTokens;
      t.costUsd += r.costUsd;
    }
    return [...map.entries()].map(([model, t]) => ({ model, ...t }));
  }
}
