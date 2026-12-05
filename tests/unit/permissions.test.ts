import { describe, expect, it } from 'vitest';
import { PermissionEngine, defaultPolicy, matchGlob, type Operation } from '../../src/security/permissions.js';

describe('glob matcher', () => {
  it('matches *, ** and ?', () => {
    expect(matchGlob('read*', 'read_file')).toBe(true);
    expect(matchGlob('read*', 'write_file')).toBe(false);
    expect(matchGlob('**/*.ts', 'a/b/c/file.ts')).toBe(true);
    expect(matchGlob('**/*.ts', 'file.ts')).toBe(true);
    expect(matchGlob('t?st.ts', 'test.ts')).toBe(true);
    expect(matchGlob('t?st.ts', 'aTest.ts')).toBe(false);
  });

  it('`**/` matches whole directories only', () => {
    expect(matchGlob('**/.env', '.env')).toBe(true);
    expect(matchGlob('**/.env', 'a/b/.env')).toBe(true);
    expect(matchGlob('**/.env', '/abs/proj/.env')).toBe(true);
    expect(matchGlob('**/.env', 'prod.env')).toBe(false);
    expect(matchGlob('**/node_modules', 'xnode_modules')).toBe(false);
    expect(matchGlob('src/**/*.ts', 'src/a.ts')).toBe(true);
  });

  it('an approval matches the same file however its path is written', () => {
    const engine = new PermissionEngine([
      { name: 'approve-writes', effect: 'allow', kind: 'file', requiresApproval: true },
    ]);
    engine.approve('file', 'src/./a.ts', 'write');
    expect(engine.evaluate({ kind: 'file', target: 'src/a.ts', action: 'write' }).decision).toBe('allow');
  });
});

describe('permission engine (SG-001)', () => {
  it('default-deny: unknown operations are denied', () => {
    const engine = new PermissionEngine([]);
    expect(engine.evaluate({ kind: 'tool', target: 'anything' }).decision).toBe('deny');
    expect(engine.evaluate({ kind: 'network', target: 'example.com' }).decision).toBe('deny');
  });

  it('default policy: reads allowed, writes/commands/network denied', () => {
    const engine = new PermissionEngine(defaultPolicy());
    expect(engine.evaluate({ kind: 'file', target: '/a/b.txt', action: 'read' }).decision).toBe('allow');
    expect(engine.evaluate({ kind: 'file', target: '/a/b.txt', action: 'write' }).decision).toBe('deny');
    expect(engine.evaluate({ kind: 'tool', target: 'read_file' }).decision).toBe('allow');
    expect(engine.evaluate({ kind: 'tool', target: 'bash' }).decision).toBe('deny');
    expect(engine.evaluate({ kind: 'command', target: 'rm -rf /' }).decision).toBe('deny');
    expect(engine.evaluate({ kind: 'network', target: 'api.example.com' }).decision).toBe('deny');
  });

  it('deny rule wins over allow rule', () => {
    const engine = new PermissionEngine([
      { name: 'allow-all-files', effect: 'allow', kind: 'file', actions: ['read', 'write'] },
      { name: 'deny-secrets', effect: 'deny', kind: 'file', match: '**/.env*' },
    ]);
    expect(engine.evaluate({ kind: 'file', target: '/a/config.json', action: 'write' }).decision).toBe('allow');
    expect(engine.evaluate({ kind: 'file', target: '/a/.env', action: 'write' }).decision).toBe('deny');
  });

  it('sensitive ops require explicit approval, then allow after approval', () => {
    const engine = new PermissionEngine([
      { name: 'allow-writes', effect: 'allow', kind: 'file', actions: ['write'], requiresApproval: true },
    ]);
    const op: Operation = { kind: 'file', target: '/a/out.txt', action: 'write' };
    expect(engine.evaluate(op).decision).toBe('approval-required');
    engine.approve('file', '/a/out.txt', 'write');
    expect(engine.evaluate(op).decision).toBe('allow');
    engine.revoke('file', '/a/out.txt', 'write');
    expect(engine.evaluate(op).decision).toBe('approval-required');
  });

  it('isAllowed is true only for fully-allowed ops', () => {
    const engine = new PermissionEngine(defaultPolicy());
    expect(engine.isAllowed({ kind: 'file', target: '/a/b.txt', action: 'read' })).toBe(true);
    expect(engine.isAllowed({ kind: 'file', target: '/a/b.txt', action: 'write' })).toBe(false);
  });
});
