/**
 * UAS — Data residency integration (IN-017).
 *
 * Wires a real provider adapter (Anthropic) through `residencyFetch` to prove
 * the residency guard sits in front of the actual outbound call:
 *
 * - A remote endpoint the user did NOT choose is blocked before any network
 *   activity (the mock inner fetch is never invoked) and the adapter surfaces a
 *   `ProviderError`.
 * - Once the user chooses the endpoint, the same call goes through.
 * - A local (loopback) endpoint is always allowed with no configuration.
 *
 * NO network, NO live keys — the inner fetch is a mock.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AnthropicAdapter } from '../../src/intelligence/providers/anthropic.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { ResidencyGuard, residencyFetch } from '../../src/security/residency.js';
import { jsonResponse, mockFetch } from '../unit/provider-mocks.js';

const req: ChatRequest = {
  model: 'claude-sonnet-4-5',
  messages: [{ role: 'user', content: [{ type: 'text', text: 'hello' }] }],
};

function anthropicOk() {
  return jsonResponse({
    id: 'msg_1',
    type: 'message',
    role: 'assistant',
    content: [{ type: 'text', text: 'hi' }],
    stop_reason: 'end_turn',
    usage: { input_tokens: 1, output_tokens: 1 },
  });
}

describe('IN-017 integration: provider adapter + residencyFetch', () => {
  let dir: string;
  let audit: AuditLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-residency-int-'));
    audit = new AuditLog({ dir: join(dir, 'audit'), actor: 'agent-1' });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('blocks a chat call to an unchosen remote endpoint (no network, ProviderError surfaced)', async () => {
    const { fetch: inner, calls } = mockFetch([anthropicOk()]);
    const guard = new ResidencyGuard({ audit });
    const adapter = new AnthropicAdapter({
      apiKey: 'sk-ant-test',
      baseUrl: 'https://api.anthropic.com',
      fetch: residencyFetch(guard, inner),
    });

    let caught: unknown;
    try {
      await adapter.chat(req);
    } catch (err) {
      caught = err;
    }

    expect(calls).toHaveLength(0); // the inner (real) fetch was never invoked
    expect(caught).toMatchObject({ code: 'unknown', retryable: false });
    expect((caught as { message: string }).message).toContain('not a user-chosen endpoint');

    // The block is recorded in the audit log as a policy violation.
    const violations = audit.query({ action: 'policy.violation' });
    expect(violations).toHaveLength(1);
    expect(violations[0]?.target).toBe('https://api.anthropic.com');
  });

  it('allows a chat call to a user-chosen remote endpoint', async () => {
    const { fetch: inner, calls } = mockFetch([anthropicOk()]);
    const guard = new ResidencyGuard({ audit, allowedEndpoints: ['https://api.anthropic.com'] });
    const adapter = new AnthropicAdapter({
      apiKey: 'sk-ant-test',
      baseUrl: 'https://api.anthropic.com',
      fetch: residencyFetch(guard, inner),
    });

    const res = await adapter.chat(req);
    expect(calls).toHaveLength(1);
    expect(res.content[0]?.type).toBe('text');

    const networkCalls = audit.query({ action: 'network.call' });
    expect(networkCalls).toHaveLength(1);
    expect(networkCalls[0]?.outcome).toBe('allowed');
  });

  it('allows a local (loopback) endpoint with no configuration (offline unaffected)', async () => {
    const { fetch: inner, calls } = mockFetch([anthropicOk()]);
    const guard = new ResidencyGuard({ audit });
    const adapter = new AnthropicAdapter({
      apiKey: 'sk-ant-test',
      baseUrl: 'http://127.0.0.1:11434',
      fetch: residencyFetch(guard, inner),
    });

    const res = await adapter.chat(req);
    expect(calls).toHaveLength(1);
    expect(res.stopReason).toBe('end');
    expect(audit.query({ action: 'policy.violation' })).toHaveLength(0);
  });
});
