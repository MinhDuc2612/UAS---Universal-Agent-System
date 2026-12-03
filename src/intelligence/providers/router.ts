/**
 * UAS — Model router (IN-007).
 *
 * Routes chat requests to provider adapters by rule, falls back to the next
 * registered adapter when one fails, and tracks cost per call.
 *
 * - Rules match on the request's model id (regex or string prefix) and name
 *   a target provider. The first matching rule wins; unmatched requests go to
 *   the first registered adapter.
 * - Fallback: on any provider failure the router tries the remaining
 *   adapters in registration order (resolved adapter first).
 * - Cost: per-model price table (USD per 1M tokens). Unknown models (e.g.
 *   local Ollama) cost 0. Every completed call appends a `CostEntry`.
 */
import type { ChatRequest, ChatResponse, ProviderAdapter, StreamEvent, UasId } from './interface.js';

/** A routing rule: model-id match → provider. */
export interface RouteRule {
  /** Match against the request model id. String = prefix match. */
  readonly match: RegExp | string;
  /** Provider id of the target adapter. */
  readonly provider: UasId;
}

/** Price per 1M tokens (USD) for a model. */
export interface ModelPrice {
  readonly inputPerMTokens: number;
  readonly outputPerMTokens: number;
}

/** One completed (or failed) call's cost record. */
export interface CostEntry {
  readonly provider: UasId;
  readonly model: UasId;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly costUsd: number;
  /** Epoch milliseconds. */
  readonly at: number;
}

export interface RouterOptions {
  /** Initial routing rules. */
  readonly rules?: readonly RouteRule[];
  /** Per-model prices (USD per 1M tokens). Unknown models cost 0. */
  readonly prices?: Partial<Record<UasId, ModelPrice>>;
}

/**
 * Routes requests across registered provider adapters with rule-based
 * selection, failure fallback, and per-call cost tracking (IN-007).
 */
export class ModelRouter {
  private readonly adapters: ProviderAdapter[] = [];
  private readonly rules: RouteRule[];
  private readonly prices: Map<UasId, ModelPrice>;
  private readonly costLog: CostEntry[] = [];

  constructor(options: RouterOptions = {}) {
    this.rules = [...(options.rules ?? [])];
    const entries: Array<[UasId, ModelPrice]> = [];
    for (const [model, price] of Object.entries(options.prices ?? {})) {
      if (price !== undefined) entries.push([model, price]);
    }
    this.prices = new Map(entries);
  }

  /** Register an adapter. Registration order defines fallback order. */
  register(adapter: ProviderAdapter): this {
    if (this.adapters.some((a) => a.id === adapter.id)) return this;
    this.adapters.push(adapter);
    return this;
  }

  /** Add a routing rule (appended; earlier rules take precedence). */
  addRule(rule: RouteRule): this {
    this.rules.push(rule);
    return this;
  }

  /** Set/override the price for a model. */
  setPrice(model: UasId, price: ModelPrice): this {
    this.prices.set(model, price);
    return this;
  }

  /** All registered adapter ids, in fallback order. */
  get providerIds(): readonly UasId[] {
    return this.adapters.map((a) => a.id);
  }

  /** The adapter a request would be routed to (no fallback applied). */
  resolve(request: ChatRequest): ProviderAdapter {
    if (this.adapters.length === 0) throw new Error('ModelRouter: no adapters registered');
    for (const rule of this.rules) {
      const hit =
        typeof rule.match === 'string' ? request.model.startsWith(rule.match) : rule.match.test(request.model);
      if (!hit) continue;
      const target = this.adapters.find((a) => a.id === rule.provider);
      if (target) return target;
    }
    return this.adapters[0]!;
  }

  /** Adapters in fallback order for a request (resolved first, then the rest). */
  private candidates(request: ChatRequest): readonly ProviderAdapter[] {
    const first = this.resolve(request);
    const rest = this.adapters.filter((a) => a !== first);
    return [first, ...rest];
  }

  /**
   * Chat with fallback: tries each candidate adapter in order until one
   * succeeds. Cost is tracked for the call that produced the response.
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    let lastError: unknown;
    for (const adapter of this.candidates(request)) {
      try {
        const response = await adapter.chat(request);
        this.recordCost(adapter.id, request.model, response.usage);
        return response;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error ? lastError : new Error(`ModelRouter: all providers failed: ${String(lastError)}`);
  }

  /**
   * Streaming chat with fallback: falls back to the next candidate only if
   * the current adapter fails before yielding any event. A mid-stream
   * failure (after events were yielded) is surfaced to the caller, not
   * retried.
   */
  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    let lastError: unknown;
    for (const adapter of this.candidates(request)) {
      let yielded = false;
      let failed = false;
      try {
        for await (const event of adapter.chatStream(request)) {
          if (event.type === 'error') {
            if (yielded) {
              yield event;
              return;
            }
            lastError = event.error;
            failed = true;
            break;
          }
          if (event.type === 'done') {
            this.recordCost(adapter.id, request.model, event.response.usage);
            yield event;
            return;
          }
          yielded = true;
          yield event;
        }
        if (!failed) {
          // Stream ended without `done`/`error` (contract violation).
          lastError = new Error(`Provider "${adapter.id}" stream ended without done/error`);
        }
      } catch (err) {
        lastError = err;
        if (yielded) throw err;
      }
      // Fall through to the next candidate.
    }
    throw lastError instanceof Error ? lastError : new Error(`ModelRouter: all providers failed: ${String(lastError)}`);
  }

  /** All cost entries, in call order. */
  get costs(): readonly CostEntry[] {
    return this.costLog;
  }

  /** Total tracked cost in USD. */
  totalCostUsd(): number {
    return this.costLog.reduce((sum, e) => sum + e.costUsd, 0);
  }

  private recordCost(provider: UasId, model: UasId, usage: { inputTokens: number; outputTokens: number }): void {
    const price = this.prices.get(model);
    const costUsd = price
      ? (usage.inputTokens * price.inputPerMTokens + usage.outputTokens * price.outputPerMTokens) / 1_000_000
      : 0;
    this.costLog.push({
      provider,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd,
      at: Date.now(),
    });
  }
}
