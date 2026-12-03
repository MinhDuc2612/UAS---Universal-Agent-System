/**
 * UAS — Resource & cost management integration tests (IF-008).
 *
 * Verifies the IF-008 ↔ IN-007 bridge: a real `ModelRouter` (with a price
 * table) tracks per-call cost, and the `CostManager` ingests those entries so
 * cost is attributed per model and the budget reflects the routed calls.
 *
 * NO network, NO live keys (scripted in-memory adapter).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ModelRouter } from '../../src/intelligence/providers/router.js';
import type {
  ChatRequest,
  ChatResponse,
  ProviderAdapter,
  StreamEvent,
  UasId,
} from '../../src/intelligence/providers/interface.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { CostManager } from '../../src/infrastructure/resource-cost/index.js';

/** A scripted in-memory adapter (no network). */
class StubAdapter implements ProviderAdapter {
  readonly id: UasId;
  readonly name: string;
  constructor(
    id: UasId,
    private readonly usage: { inputTokens: number; outputTokens: number }
  ) {
    this.id = id;
    this.name = id;
  }
  async listModels() {
    return [];
  }
  async chat(request: ChatRequest): Promise<ChatResponse> {
    return {
      model: request.model,
      content: [{ type: 'text', text: 'ok' }],
      stopReason: 'end',
      usage: this.usage,
    };
  }
  async *chatStream(_request: ChatRequest): AsyncGenerator<StreamEvent> {
    yield { type: 'textDelta', text: 'ok' };
    yield { type: 'done', response: await this.chat(_request) };
  }
}

describe('IF-008 ↔ IN-007 bridge (integration)', () => {
  let dir: string;
  let audit: AuditLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-if008-int-'));
    audit = new AuditLog({ dir: join(dir, 'audit'), actor: 'test-agent' });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('ingests router costs and attributes them per model', async () => {
    const router = new ModelRouter({
      prices: { 'claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 } },
    });
    router.register(new StubAdapter('anthropic', { inputTokens: 1000, outputTokens: 500 }));

    await router.chat({ model: 'claude-x', messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }] });
    await router.chat({
      model: 'claude-x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi again' }] }],
    });

    const mgr = new CostManager({ prices: { 'claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 } }, audit });
    const n = mgr.ingestRouter(router, { user: 'alice', agent: 'agent-1' });
    expect(n).toBe(2);
    // Two calls of (1000*3 + 500*15)/1M = $0.0105 each → $0.021 total.
    expect(mgr.totalCostUsd()).toBeCloseTo(0.021, 9);
    const byModel = mgr.ledger.byModel().find((m) => m.model === 'claude-x');
    expect(byModel?.calls).toBe(2);
    expect(byModel?.inputTokens).toBe(2000);
    expect(mgr.ledger.attribution().find((a) => a.user === 'alice')?.costUsd).toBeCloseTo(0.021, 9);
  });

  it('a routed call recorded via recordCall enforces the budget + audits a breach', async () => {
    const router = new ModelRouter({
      prices: { 'claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 } },
    });
    router.register(new StubAdapter('anthropic', { inputTokens: 100_000, outputTokens: 0 }));

    const mgr = new CostManager({
      prices: { 'claude-x': { inputPerMTokens: 3, outputPerMTokens: 15 } },
      limits: { maxCostUsd: 0.1 },
      audit,
    });

    // The router resolves the call; the manager records it against the budget.
    const response = await router.chat({
      model: 'claude-x',
      messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
    });
    mgr.recordCall({
      provider: 'anthropic',
      model: response.model,
      inputTokens: response.usage.inputTokens,
      outputTokens: response.usage.outputTokens,
      attribution: { agent: 'agent-1' },
    });

    // $0.30 > $0.10 limit → a breach is recorded.
    const [entry] = audit.query({ action: 'spending.breach' });
    expect(entry).toBeDefined();
    expect(entry?.outcome).toBe('breached');
    expect(mgr.budget.isExhausted()).toBe(true);
  });
});
