/**
 * UAS — Data residency enforcement tests (IN-017).
 *
 * Verifies:
 * - Local destinations (loopback / file) are always allowed — no config needed
 *   (offline / local-model operation is unaffected).
 * - Remote destinations are allowed ONLY when the user explicitly chose the
 *   endpoint; with no endpoints configured, no remote call is permitted
 *   (fail closed).
 * - Endpoint matching is by origin (path stripped); non-URL entries ignored.
 * - Decisions are recorded to the SG-012 audit log: `network.call` (allowed)
 *   and `policy.violation` (blocked), with the origin — never the payload.
 * - `residencyFetch` blocks a call before the inner fetch runs and rejects with
 *   a `ProviderError`-shaped value.
 *
 * NO network, NO live keys.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AuditLog, readAuditLog } from '../../../src/security/audit-log.js';
import {
  ResidencyGuard,
  endpointsFromProviders,
  isLocalDestination,
  residencyFetch,
  urlOrigin,
} from '../../../src/security/residency.js';

describe('IN-017 helpers', () => {
  describe('urlOrigin', () => {
    it('returns the origin (protocol + host + port), stripping the path', () => {
      expect(urlOrigin('https://api.anthropic.com/v1/messages')).toBe('https://api.anthropic.com');
      expect(urlOrigin('http://127.0.0.1:11434/api/chat')).toBe('http://127.0.0.1:11434');
    });
    it('returns undefined for a non-URL', () => {
      expect(urlOrigin('not a url')).toBeUndefined();
    });
  });

  describe('isLocalDestination', () => {
    it('treats loopback hosts as local', () => {
      expect(isLocalDestination('http://127.0.0.1:11434/api/chat')).toBe(true);
      expect(isLocalDestination('http://localhost:11434/api/chat')).toBe(true);
      expect(isLocalDestination('http://[::1]:11434/api/chat')).toBe(true);
      expect(isLocalDestination('http://0.0.0.0:8080/x')).toBe(true);
      expect(isLocalDestination('http://myhost.localhost:9000/x')).toBe(true);
    });
    it('treats file:// as local (data never leaves the machine)', () => {
      expect(isLocalDestination('file:///tmp/foo.txt')).toBe(true);
    });
    it('treats remote hosts as non-local', () => {
      expect(isLocalDestination('https://api.anthropic.com/v1/messages')).toBe(false);
      expect(isLocalDestination('https://api.openai.com/v1/chat/completions')).toBe(false);
      expect(isLocalDestination('https://example.com')).toBe(false);
    });
  });

  describe('endpointsFromProviders', () => {
    it('collects baseUrl values from provider config objects', () => {
      const providers = {
        anthropic: { baseUrl: 'https://api.anthropic.com', apiKey: 'sk-x' },
        ollama: { baseUrl: 'http://127.0.0.1:11434' },
      };
      expect(endpointsFromProviders(providers)).toEqual(['https://api.anthropic.com', 'http://127.0.0.1:11434']);
    });
    it('ignores providers with no baseUrl', () => {
      expect(endpointsFromProviders({ anthropic: { apiKey: 'sk-x' } })).toEqual([]);
    });
    it('ignores non-object values and empty maps', () => {
      expect(endpointsFromProviders({ anthropic: 'nope' as unknown } as Record<string, unknown>)).toEqual([]);
      expect(endpointsFromProviders({})).toEqual([]);
    });
  });
});

describe('ResidencyGuard (IN-017)', () => {
  let dir: string;
  let audit: AuditLog;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-residency-'));
    audit = new AuditLog({ dir: join(dir, 'audit'), actor: 'test-agent' });
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  describe('local destinations (no config needed)', () => {
    it('allows a loopback call with no endpoints configured (offline unaffected)', () => {
      const guard = new ResidencyGuard({ audit });
      const decision = guard.checkOutbound('http://127.0.0.1:11434/api/chat');
      expect(decision.allowed).toBe(true);
      expect(decision.local).toBe(true);
      expect(decision.origin).toBe('http://127.0.0.1:11434');
    });

    it('allows a file:// destination', () => {
      const guard = new ResidencyGuard({ audit });
      expect(guard.checkOutbound('file:///tmp/foo.txt').allowed).toBe(true);
    });
  });

  describe('remote destinations (fail closed)', () => {
    it('blocks a remote call when no endpoints are configured', () => {
      const guard = new ResidencyGuard({ audit });
      const decision = guard.checkOutbound('https://api.anthropic.com/v1/messages');
      expect(decision.allowed).toBe(false);
      expect(decision.local).toBe(false);
      expect(decision.origin).toBe('https://api.anthropic.com');
    });

    it('allows a remote call only to a user-chosen endpoint', () => {
      const guard = new ResidencyGuard({ audit, allowedEndpoints: ['https://api.anthropic.com'] });
      expect(guard.checkOutbound('https://api.anthropic.com/v1/messages').allowed).toBe(true);
    });

    it('blocks a remote call to a different endpoint even when one is configured', () => {
      const guard = new ResidencyGuard({ audit, allowedEndpoints: ['https://api.anthropic.com'] });
      expect(guard.checkOutbound('https://api.openai.com/v1/chat/completions').allowed).toBe(false);
    });

    it('matches endpoints by origin (path stripped)', () => {
      const guard = new ResidencyGuard({ audit, allowedEndpoints: ['https://api.anthropic.com/v1'] });
      expect(guard.checkOutbound('https://api.anthropic.com/v1/messages').allowed).toBe(true);
    });

    it('ignores non-URL entries in the allowlist', () => {
      const guard = new ResidencyGuard({ audit, allowedEndpoints: ['not a url', 'https://api.anthropic.com'] });
      expect(guard.allowedEndpoints).toEqual(['https://api.anthropic.com']);
      expect(guard.checkOutbound('https://api.anthropic.com/v1/messages').allowed).toBe(true);
    });
  });

  describe('audit integration (SG-012)', () => {
    it('records an allowed local call as network.call (outcome allowed, local true)', () => {
      const guard = new ResidencyGuard({ audit });
      guard.checkOutbound('http://127.0.0.1:11434/api/chat');
      const [entry] = audit.query({ action: 'network.call' });
      expect(entry).toBeDefined();
      expect(entry?.outcome).toBe('allowed');
      expect(entry?.target).toBe('http://127.0.0.1:11434');
      expect(entry?.context?.local).toBe(true);
      expect(entry?.actor).toBe('test-agent');
    });

    it('records an allowed remote call as network.call (local false)', () => {
      const guard = new ResidencyGuard({ audit, allowedEndpoints: ['https://api.anthropic.com'] });
      guard.checkOutbound('https://api.anthropic.com/v1/messages');
      const [entry] = audit.query({ action: 'network.call' });
      expect(entry?.outcome).toBe('allowed');
      expect(entry?.context?.local).toBe(false);
    });

    it('records a blocked remote call as policy.violation (outcome blocked)', () => {
      const guard = new ResidencyGuard({ audit });
      guard.checkOutbound('https://api.anthropic.com/v1/messages');
      const [entry] = audit.query({ action: 'policy.violation' });
      expect(entry).toBeDefined();
      expect(entry?.outcome).toBe('blocked');
      expect(entry?.target).toBe('https://api.anthropic.com');
      // The origin is recorded, never the payload.
      expect(JSON.stringify(entry?.context)).not.toContain('payload');
    });

    it('is a no-op (no throw) when no audit log is configured', () => {
      const guard = new ResidencyGuard({});
      expect(() => guard.checkOutbound('https://api.anthropic.com/v1/messages')).not.toThrow();
    });
  });
});

describe('residencyFetch (IN-017)', () => {
  it('calls the inner fetch for an allowed (local) destination', async () => {
    const guard = new ResidencyGuard({});
    let innerCalls = 0;
    const inner = async () => {
      innerCalls += 1;
      return new Response('ok', { status: 200 });
    };
    const wrapped = residencyFetch(guard, inner);
    const res = await wrapped('http://127.0.0.1:11434/api/chat');
    expect(res.status).toBe(200);
    expect(innerCalls).toBe(1);
  });

  it('blocks a remote call before the inner fetch runs and rejects with a ProviderError shape', async () => {
    const guard = new ResidencyGuard({});
    let innerCalls = 0;
    const inner = async () => {
      innerCalls += 1;
      return new Response('ok', { status: 200 });
    };
    const wrapped = residencyFetch(guard, inner);
    let caught: unknown;
    try {
      await wrapped('https://api.anthropic.com/v1/messages');
    } catch (err) {
      caught = err;
    }
    expect(innerCalls).toBe(0); // the inner fetch was never invoked
    expect(caught).toEqual({
      code: 'unknown',
      message: expect.stringContaining('not a user-chosen endpoint'),
      retryable: false,
    });
  });

  it('allows a remote call to a user-chosen endpoint', async () => {
    const guard = new ResidencyGuard({ allowedEndpoints: ['https://api.anthropic.com'] });
    let innerCalls = 0;
    const inner = async () => {
      innerCalls += 1;
      return new Response('ok', { status: 200 });
    };
    const wrapped = residencyFetch(guard, inner);
    const res = await wrapped('https://api.anthropic.com/v1/messages');
    expect(res.status).toBe(200);
    expect(innerCalls).toBe(1);
  });
});

describe('residency + audit on disk (IN-017)', () => {
  it('writes blocked remote calls to the durable JSONL audit log', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'uas-residency-disk-'));
    try {
      const auditDir = join(dir, 'audit');
      const guard = new ResidencyGuard({ audit: new AuditLog({ dir: auditDir, actor: 'agent-1' }) });
      guard.checkOutbound('https://api.anthropic.com/v1/messages'); // blocked

      const entries = readAuditLog(join(auditDir, 'audit.jsonl'));
      expect(entries).toHaveLength(1);
      expect(entries[0]?.action).toBe('policy.violation');
      expect(entries[0]?.outcome).toBe('blocked');
      expect(entries[0]?.target).toBe('https://api.anthropic.com');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});
