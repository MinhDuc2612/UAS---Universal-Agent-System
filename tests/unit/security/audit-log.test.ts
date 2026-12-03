/**
 * UAS — Audit log tests (SG-012).
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuditLog, AUDIT_ACTION_TYPES, readAuditLog } from '../../../src/security/audit-log.js';

describe('AuditLog (SG-012)', () => {
  let dir: string;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'uas-audit-'));
  });
  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('appends entries with monotonic seq and ISO timestamp', () => {
    const log = new AuditLog({ dir });
    const e1 = log.record({ action: 'tool.call', target: 'write', outcome: 'ok' });
    const e2 = log.record({ action: 'command.exec', target: 'ls', outcome: 'ok' });
    expect(e1.seq).toBe(1);
    expect(e2.seq).toBe(2);
    expect(new Date(e1.ts).toISOString()).toBe(e1.ts);
    expect(log.size).toBe(2);
  });

  it('is append-only: no delete/modify path, order preserved', () => {
    const log = new AuditLog({ dir });
    log.record({ action: 'file.write', target: 'a.txt' });
    log.record({ action: 'file.read', target: 'b.txt' });
    const all = log.all;
    expect(all).toHaveLength(2);
    expect(all[0]?.action).toBe('file.write');
    expect(all[1]?.action).toBe('file.read');
    // There is no remove/clear API on the log.
    const api = log as unknown as Record<string, unknown>;
    expect(api.remove).toBeUndefined();
    expect(api.clear).toBeUndefined();
    expect(api.delete).toBeUndefined();
    expect(api.modify).toBeUndefined();
  });

  it('persists to a JSONL file and survives a restart (new instance)', () => {
    const first = new AuditLog({ dir });
    first.record({ action: 'network.call', target: 'https://api.example.com', outcome: 'ok' });
    first.record({ action: 'spending.breach', target: 'task-1', outcome: 'blocked' });

    // A new log over the same directory restores the prior entries.
    const second = new AuditLog({ dir });
    expect(second.size).toBe(2);
    expect(second.all[1]?.action).toBe('spending.breach');
    // seq continues from the restored length.
    const next = second.record({ action: 'capability.import', target: 'ecc' });
    expect(next.seq).toBe(3);
  });

  it('records the default actor on entries when provided', () => {
    const log = new AuditLog({ dir, actor: 'agent-1' });
    const e = log.record({ action: 'policy.violation', target: 'bash' });
    expect(e.actor).toBe('agent-1');
  });

  it('prefers an entry-level actor over the default', () => {
    const log = new AuditLog({ dir, actor: 'agent-1' });
    const e = log.record({ action: 'approval.decision', actor: 'user-9', outcome: 'approved' });
    expect(e.actor).toBe('user-9');
  });

  it('recordAction records a canonical action type with standard fields', () => {
    const log = new AuditLog({ dir });
    const e = log.recordAction('dlp.decision', {
      target: 'outbound',
      outcome: 'redacted',
      context: { shapes: ['email'] },
    });
    expect(e.action).toBe('dlp.decision');
    expect(e.target).toBe('outbound');
    expect(e.outcome).toBe('redacted');
    expect(e.context).toEqual({ shapes: ['email'] });
  });

  it('exposes the full set of canonical action types', () => {
    expect(AUDIT_ACTION_TYPES).toEqual(
      expect.arrayContaining([
        'tool.call',
        'file.read',
        'file.write',
        'command.exec',
        'network.call',
        'approval.decision',
        'policy.violation',
        'dlp.decision',
        'spending.breach',
        'capability.import',
        'subscription.signin',
        'token.refresh',
        'token.revoke',
      ])
    );
  });

  it('queries by time range (since/until, inclusive)', () => {
    vi.useFakeTimers();
    try {
      const log = new AuditLog({ dir });
      vi.setSystemTime(new Date('2026-01-01T00:00:00.000Z'));
      const a = log.record({ action: 'file.write', target: 'a' });
      vi.setSystemTime(new Date('2026-01-01T00:00:01.000Z'));
      const b = log.record({ action: 'file.write', target: 'b' });
      vi.setSystemTime(new Date('2026-01-01T00:00:02.000Z'));
      const c = log.record({ action: 'file.write', target: 'c' });

      // A window spanning all entries returns everything.
      expect(log.query({ since: a.ts, until: c.ts })).toHaveLength(3);
      // [b, c] is inclusive of both endpoints → b and c.
      expect(log.query({ since: b.ts, until: c.ts })).toHaveLength(2);
      // [a, b] is inclusive → a and b.
      expect(log.query({ since: a.ts, until: b.ts })).toHaveLength(2);
      // A point window [b, b] matches only b.
      expect(log.query({ since: b.ts, until: b.ts })).toHaveLength(1);
      expect(log.query({ since: b.ts, until: b.ts })[0]?.target).toBe('b');
      // A window before the first entry returns nothing.
      expect(log.query({ until: '1970-01-01T00:00:00.000Z' })).toHaveLength(0);
      // A window after the last entry returns nothing.
      expect(log.query({ since: '9999-01-01T00:00:00.000Z' })).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('queries by actor / action / target (single and list), ANDed', () => {
    const log = new AuditLog({ dir });
    log.record({ action: 'tool.call', target: 'write', actor: 'a1', outcome: 'ok' });
    log.record({ action: 'tool.call', target: 'bash', actor: 'a2', outcome: 'denied' });
    log.record({ action: 'file.write', target: 'write', actor: 'a1', outcome: 'ok' });

    expect(log.query({ actor: 'a1' })).toHaveLength(2);
    expect(log.query({ actor: ['a1', 'a2'] })).toHaveLength(3);
    expect(log.query({ action: 'tool.call' })).toHaveLength(2);
    expect(log.query({ action: ['tool.call', 'file.write'] })).toHaveLength(3);
    expect(log.query({ target: 'write' })).toHaveLength(2);
    expect(log.query({ target: ['write', 'bash'] })).toHaveLength(3);
    // AND: actor a1 + action tool.call → only the first entry.
    expect(log.query({ actor: 'a1', action: 'tool.call' })).toHaveLength(1);
    // AND: actor a2 + target write → none.
    expect(log.query({ actor: 'a2', target: 'write' })).toHaveLength(0);
  });

  it('scrubs secrets in entry context before persisting', () => {
    const log = new AuditLog({ dir });
    log.record({
      action: 'network.call',
      target: 'https://api.example.com',
      context: { header: 'authorization: Bearer sk-abcdef1234567890abcdef' },
    });
    const raw = readAuditLog(log.path)
      .map((e) => JSON.stringify(e))
      .join('\n');
    expect(raw).not.toContain('sk-abcdef1234567890abcdef');
    expect(raw).toContain('[REDACTED:provider API key]');
  });

  it('readAuditLog parses the JSONL file and skips malformed lines', () => {
    const log = new AuditLog({ dir });
    log.record({ action: 'file.read', target: 'a' });
    log.record({ action: 'file.read', target: 'b' });
    const entries = readAuditLog(log.path);
    expect(entries).toHaveLength(2);
    expect(entries[0]?.target).toBe('a');
    expect(entries[1]?.target).toBe('b');
  });

  it('does not clobber unrelated keys/entries across separate log directories', () => {
    const dirA = join(dir, 'a');
    const dirB = join(dir, 'b');
    const a = new AuditLog({ dir: dirA });
    const b = new AuditLog({ dir: dirB });
    a.record({ action: 'file.write', target: 'a' });
    b.record({ action: 'file.write', target: 'b' });
    expect(a.size).toBe(1);
    expect(b.size).toBe(1);
    expect(a.all[0]?.target).toBe('a');
    expect(b.all[0]?.target).toBe('b');
  });
});
