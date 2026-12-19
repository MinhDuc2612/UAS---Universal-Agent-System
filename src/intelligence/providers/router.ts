/**
 * UAS — Model router (IN-007).
 *
 * Routes chat requests to provider adapters by rule, falls back to the next
 * registered adapter when one fails, and tracks cost per call.
 *
 * - Rules match on the request's model id (regex or string prefix) and name
 *   a target provider. The first matching rule wins; unmatched requests go to
 *   the first registered adapter.
 * - Fallback is explicit: a failed call moves on only along the matched
 *   rule's `fallback` list (each entry names its own provider + model). There
 *   is no implicit "try every adapter" — that sent prompts for a local model
 *   to cloud providers, under a model id they do not even serve.
 * - Cost: per-model price table (USD per 1M tokens). Unknown models (e.g.
 *   local Ollama) cost 0. Every completed call appends a `CostEntry`.
 */
import type { ChatRequest, ChatResponse, ModelInfo, ProviderAdapter, StreamEvent, UasId } from './interface.js';
import { CapabilityError, seesImages } from './capabilities.js';
import { toProviderErrorFromUnknown } from './http.js';

/** Clear guidance when every provider is off (Phase 7d). */
export const NO_PROVIDER_ON =
  'No provider is on. Open Settings in the dashboard (uas serve) or run: uas provider on <name>';

/** Model id a caller sends when it names no model; replaced by `defaultModel`. */
export const DEFAULT_MODEL = 'default';

/** A provider + the model id to ask it for. */
export interface RouteTarget {
  readonly provider: UasId;
  readonly model: UasId;
}

/** A routing rule: model-id match → provider (+ optional explicit fallbacks). */
export interface RouteRule {
  /** Match against the request model id. String = prefix match. */
  readonly match: RegExp | string;
  /** Provider id of the target adapter. */
  readonly provider: UasId;
  /** Tried in order when the target fails. Nothing else is ever tried. */
  readonly fallback?: readonly RouteTarget[];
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
  /** Fail instead of sending an unmatched model to the first adapter. */
  readonly strict?: boolean;
  /** Initial routing rules. */
  readonly rules?: readonly RouteRule[];
  /** Per-model prices (USD per 1M tokens). Unknown models cost 0. */
  readonly prices?: Partial<Record<UasId, ModelPrice>>;
  /** Model used for requests whose model is `DEFAULT_MODEL`. */
  readonly defaultModel?: UasId;
}

/**
 * Routes requests across registered provider adapters with rule-based
 * selection, failure fallback, and per-call cost tracking (IN-007).
 */
export class ModelRouter {
  private readonly adapters: ProviderAdapter[] = [];
  private readonly rules: RouteRule[];
  private readonly strict: boolean;
  private readonly prices: Map<UasId, ModelPrice>;
  private readonly costLog: CostEntry[] = [];
  private defaultModel: UasId | undefined;

  constructor(options: RouterOptions = {}) {
    this.strict = options.strict === true;
    this.rules = [...(options.rules ?? [])];
    this.defaultModel = options.defaultModel;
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

  /** Reload configured providers in place, keeping plugin adapters and the cost history. */
  reloadFrom(next: ModelRouter): void {
    const nextIds = new Set(next.adapters.map((a) => a.id));
    const plugins = this.adapters.filter((a) => !nextIds.has(a.id));
    const pluginIds = new Set(plugins.map((a) => a.id));
    const pluginRules = this.rules.filter((rule) => pluginIds.has(rule.provider));
    this.adapters.splice(0, this.adapters.length, ...next.adapters, ...plugins);
    this.rules.splice(0, this.rules.length, ...pluginRules, ...next.rules);
    this.prices.clear();
    for (const [model, price] of next.prices) this.prices.set(model, price);
    this.defaultModel = next.defaultModel;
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

  /** Models of every registered adapter; one adapter failing does not hide the others. */
  async listModels(): Promise<readonly ModelInfo[]> {
    // Model ids are provider-scoped (`llama3.1:8b` has no provider in it), so say which adapter serves each one.
    const lists = await Promise.allSettled(
      this.adapters.map(async (a) => (await a.listModels()).map((m) => ({ ...m, provider: a.id })))
    );
    return lists.flatMap((r) => (r.status === 'fulfilled' ? r.value : []));
  }

  /** The adapter a request would be routed to (no fallback applied). */
  resolve(request: ChatRequest): ProviderAdapter {
    return this.route(this.withModel(request)).adapter;
  }

  /** Swap `DEFAULT_MODEL` for the configured default; refuse when there is none. */
  private withModel(request: ChatRequest): ChatRequest {
    if (request.model !== DEFAULT_MODEL) return request;
    if (this.defaultModel === undefined) {
      throw new Error('No model chosen: pass --model <id>, or set "defaultModel" in ~/.uas/config.json');
    }
    return { ...request, model: this.defaultModel };
  }

  /** First rule whose match hits and whose provider is registered. */
  private route(request: ChatRequest): { adapter: ProviderAdapter; rule?: RouteRule } {
    if (this.adapters.length === 0) {
      throw new Error(this.strict ? NO_PROVIDER_ON : 'ModelRouter: no adapters registered');
    }
    for (const rule of this.rules) {
      const hit =
        typeof rule.match === 'string' ? request.model.startsWith(rule.match) : rule.match.test(request.model);
      if (!hit) continue;
      const adapter = this.adapters.find((a) => a.id === rule.provider);
      if (adapter) return { adapter, rule };
    }
    if (this.strict) {
      throw new Error(`No provider is on for model "${request.model}". Open Settings or run: uas provider list`);
    }
    return { adapter: this.adapters[0]! };
  }

  /** The resolved call, then the matched rule's explicit fallbacks (registered ones only). */
  private candidates(request: ChatRequest): ReadonlyArray<{ adapter: ProviderAdapter; request: ChatRequest }> {
    const resolved = this.withModel(request);
    const { adapter, rule } = this.route(resolved);
    const out = [{ adapter, request: resolved }];
    for (const target of rule?.fallback ?? []) {
      const fallback = this.adapters.find((a) => a.id === target.provider);
      if (fallback) out.push({ adapter: fallback, request: { ...request, model: target.model } });
    }
    if (!request.messages.some((m) => m.content.some((b) => b.type === 'image'))) return out;
    // IN-013: an image skips a model known to be text-only; a model no table knows is tried.
    const able = out.filter((c) => seesImages(c.adapter.id, c.request.model) !== false);
    if (able.length === 0) {
      throw new CapabilityError(
        `Model "${resolved.model}" cannot read images. Use a vision model (claude-*, gpt-4o, gemini-*, or an Ollama vision model such as qwen2.5vl), or add one to this route's fallback list.`
      );
    }
    return able;
  }

  /**
   * Chat with fallback: tries the resolved adapter, then the matched rule's
   * explicit fallbacks, until one succeeds. Cost is tracked for the call that produced the response.
   */
  async chat(request: ChatRequest): Promise<ChatResponse> {
    let lastError: unknown;
    for (const { adapter, request: call } of this.candidates(request)) {
      try {
        const response = await adapter.chat(call);
        this.recordCost(adapter, call.model, response.usage);
        return response;
      } catch (err) {
        lastError = err;
      }
    }
    throw lastError instanceof Error
      ? lastError
      : new Error(`ModelRouter: all providers failed: ${toProviderErrorFromUnknown(lastError).message}`);
  }

  /**
   * Streaming chat with fallback: falls back to the next candidate only if
   * the current adapter fails before yielding any event. A mid-stream
   * failure (after events were yielded) is surfaced to the caller, not
   * retried.
   */
  async *chatStream(request: ChatRequest): AsyncGenerator<StreamEvent> {
    let lastError: unknown;
    for (const { adapter, request: call } of this.candidates(request)) {
      let yielded = false;
      let failed = false;
      try {
        for await (const event of adapter.chatStream(call)) {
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
            this.recordCost(adapter, call.model, event.response.usage);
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
    throw lastError instanceof Error
      ? lastError
      : new Error(`ModelRouter: all providers failed: ${toProviderErrorFromUnknown(lastError).message}`);
  }

  /** All cost entries, in call order. */
  get costs(): readonly CostEntry[] {
    return this.costLog;
  }

  /** Total tracked cost in USD. */
  totalCostUsd(): number {
    return this.costLog.reduce((sum, e) => sum + e.costUsd, 0);
  }

  private recordCost(
    adapter: ProviderAdapter,
    model: UasId,
    usage: { inputTokens: number; outputTokens: number }
  ): void {
    const price = adapter.billing === 'flat' ? undefined : (this.prices.get(model) ?? adapter.price?.(model)); // plans: quota, not money
    const costUsd = price
      ? (usage.inputTokens * price.inputPerMTokens + usage.outputTokens * price.outputPerMTokens) / 1_000_000
      : 0;
    this.costLog.push({
      provider: adapter.id,
      model,
      inputTokens: usage.inputTokens,
      outputTokens: usage.outputTokens,
      costUsd,
      at: Date.now(),
    });
  }
}
