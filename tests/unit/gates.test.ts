import { describe, expect, it } from 'vitest';
import { SecurityGates } from '../../src/security/gates.js';

describe('security gates (SG-008)', () => {
  it('default-deny: gated destructive ops are blocked until approved', () => {
    const gates = new SecurityGates();
    for (const op of ['delete', 'drop', 'force-push', 'reset-hard', 'overwrite', 'rm']) {
      const result = gates.checkDestructive(op, 'target');
      expect(result.allowed).toBe(false);
      expect(result.gate).toBe('destructive');
      expect(result.reason).toContain('requires approval');
    }
  });

  it('non-gated destructive ops pass without approval', () => {
    const gates = new SecurityGates();
    const result = gates.checkDestructive('rename', 'target');
    expect(result.allowed).toBe(true);
    expect(result.record).toBeUndefined();
  });

  it('approval unlocks the specific target, not other targets', () => {
    const gates = new SecurityGates();
    gates.approve('destructive', 'file-a.txt', 'user confirmed');
    expect(gates.checkDestructive('delete', 'file-a.txt').allowed).toBe(true);
    expect(gates.checkDestructive('delete', 'file-b.txt').allowed).toBe(false);
  });

  it('protected config files require approval; other files pass', () => {
    const gates = new SecurityGates();
    expect(gates.checkConfigWrite('package.json').allowed).toBe(false);
    expect(gates.checkConfigWrite('tsconfig.json').allowed).toBe(false);
    expect(gates.checkConfigWrite('.env').allowed).toBe(false);
    expect(gates.checkConfigWrite('.env.production').allowed).toBe(false);
    expect(gates.checkConfigWrite('.github/workflows/ci.yml').allowed).toBe(false);
    expect(gates.checkConfigWrite('src/app.ts').allowed).toBe(true);
    expect(gates.checkConfigWrite('notes/readme.md').allowed).toBe(true);
  });

  it('approved config writes are allowed and carry the governance record', () => {
    const gates = new SecurityGates();
    gates.approve('config', 'package.json', 'dependency bump');
    const result = gates.checkConfigWrite('package.json');
    expect(result.allowed).toBe(true);
    expect(result.protected).toBe(true);
    expect(result.record?.decision).toBe('allowed');
    expect(result.record?.reason).toBe('dependency bump');
  });

  it('captures governance records in order with full audit fields', () => {
    const gates = new SecurityGates({ now: () => '2026-11-29T00:00:00.000Z', idFactory: () => 'gov_test' });
    gates.checkDestructive('delete', 'x.txt'); // no record for a denial without explicit deny()
    gates.deny('destructive', 'x.txt', 'not now', 'alice');
    gates.approve('config', '.env', 'rotation', 'bob');
    const records = gates.governanceRecords();
    expect(records).toHaveLength(2);
    expect(records[0]).toMatchObject({
      gate: 'destructive',
      target: 'x.txt',
      decision: 'denied',
      reason: 'not now',
      actor: 'alice',
      at: '2026-11-29T00:00:00.000Z',
    });
    expect(records[1]).toMatchObject({
      gate: 'config',
      target: '.env',
      decision: 'allowed',
      reason: 'rotation',
      actor: 'bob',
    });
  });

  it('supports custom protected patterns and gated ops', () => {
    const gates = new SecurityGates({}, ['custom.yml'], ['nuke']);
    expect(gates.checkConfigWrite('custom.yml').allowed).toBe(false);
    expect(gates.checkConfigWrite('package.json').allowed).toBe(true);
    expect(gates.checkDestructive('nuke', 'all').allowed).toBe(false);
    expect(gates.checkDestructive('delete', 'all').allowed).toBe(true);
  });
});
