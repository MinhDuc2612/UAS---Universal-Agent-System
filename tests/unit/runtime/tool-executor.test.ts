import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { PermissionEngine, type PermissionRule } from '../../../src/security/permissions.js';
import { NullSandbox, Sandbox } from '../../../src/security/sandbox.js';
import { BUILTIN_TOOLS, ToolExecutor } from '../../../src/runtime/tool-executor.js';

/** A permissive policy for tests: allow all file + tool + command ops. */
function permissivePolicy(): PermissionRule[] {
  return [
    { name: 'allow-files', effect: 'allow', kind: 'file' },
    { name: 'allow-tools', effect: 'allow', kind: 'tool' },
    { name: 'allow-commands', effect: 'allow', kind: 'command' },
  ];
}

describe('tool executor (RT-002)', () => {
  let root: string;
  let executor: ToolExecutor;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-tools-'));
    executor = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine(permissivePolicy()),
    });
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('exposes the six built-in tool definitions', () => {
    const names = executor.toolNames;
    expect(names).toEqual(['read', 'write', 'edit', 'bash', 'search', 'grep']);
    const defs = executor.definitions();
    expect(defs).toHaveLength(6);
    for (const def of defs) {
      expect(def.name).toBeTruthy();
      expect(def.description).toBeTruthy();
      expect(def.parameters.type).toBe('object');
    }
  });

  it('write then read a file', async () => {
    const w = await executor.execute('write', { path: 'hello.txt', content: 'hi there' });
    expect(w.ok).toBe(true);
    const r = await executor.execute('read', { path: 'hello.txt' });
    expect(r.ok).toBe(true);
    expect(r.output).toBe('hi there');
  });

  it('edit replaces text in an existing file', async () => {
    await executor.execute('write', { path: 'a.txt', content: 'foo bar foo' });
    const e = await executor.execute('edit', { path: 'a.txt', oldText: 'bar', newText: 'baz' });
    expect(e.ok).toBe(true);
    const r = await executor.execute('read', { path: 'a.txt' });
    expect(r.output).toBe('foo baz foo');
  });

  it('edit fails when oldText is not found', async () => {
    await executor.execute('write', { path: 'a.txt', content: 'abc' });
    const e = await executor.execute('edit', { path: 'a.txt', oldText: 'zzz', newText: 'q' });
    expect(e.ok).toBe(false);
    expect(e.error).toContain('not found');
  });

  it('search finds files by glob', async () => {
    await executor.execute('write', { path: 'src/main.ts', content: 'x' });
    await executor.execute('write', { path: 'src/util.ts', content: 'y' });
    await executor.execute('write', { path: 'readme.md', content: 'z' });
    const s = await executor.execute('search', { pattern: '**/*.ts' });
    expect(s.ok).toBe(true);
    expect(s.output).toContain('src/main.ts');
    expect(s.output).toContain('src/util.ts');
    expect(s.output).not.toContain('readme.md');
  });

  it('grep finds lines matching a regex', async () => {
    await executor.execute('write', { path: 'code.ts', content: 'const a = 1;\nconst b = 2;\nlet c = 3;' });
    const g = await executor.execute('grep', { pattern: 'const' });
    expect(g.ok).toBe(true);
    expect(g.output).toContain('code.ts:1');
    expect(g.output).toContain('code.ts:2');
    expect(g.output).not.toContain('code.ts:3');
  });

  it('bash refuses to run without an isolation backend (default-deny)', async () => {
    const b = await executor.execute('bash', { command: 'echo hi' });
    expect(b.ok).toBe(false);
    expect(b.error).toMatch(/not available|default-deny/);
  });

  it('rejects file paths that escape the sandbox root', async () => {
    const r = await executor.execute('read', { path: '../../etc/passwd' });
    expect(r.ok).toBe(false);
    expect(r.error).toMatch(/escapes sandbox root/);
  });

  it('denies a tool when the policy denies it (SG-001)', async () => {
    const strict = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([
        { name: 'allow-read', effect: 'allow', kind: 'file', actions: ['read'] },
        { name: 'deny-writes', effect: 'deny', kind: 'file', actions: ['write'] },
      ]),
    });
    const w = await strict.execute('write', { path: 'x.txt', content: 'no' });
    expect(w.ok).toBe(false);
    expect(w.error).toContain('Denied by policy');
  });

  it('requires approval for approval-required ops and honors the approver', async () => {
    const withApprover = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([
        { name: 'allow-writes-approval', effect: 'allow', kind: 'file', actions: ['write'], requiresApproval: true },
      ]),
      approver: () => true,
    });
    const ok = await withApprover.execute('write', { path: 'ok.txt', content: 'yes' });
    expect(ok.ok).toBe(true);

    const noApprover = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([
        { name: 'allow-writes-approval', effect: 'allow', kind: 'file', actions: ['write'], requiresApproval: true },
      ]),
    });
    const denied = await noApprover.execute('write', { path: 'no.txt', content: 'no' });
    expect(denied.ok).toBe(false);
    expect(denied.error).toContain('Approval required');
  });

  it("'once' approves one call only; true is remembered", async () => {
    const make = (answer: true | 'once') => {
      let asked = 0;
      const ex = new ToolExecutor({
        root,
        sandbox: new Sandbox({ root, backend: new NullSandbox() }),
        permissions: new PermissionEngine([
          { name: 'allow-writes-approval', effect: 'allow', kind: 'file', actions: ['write'], requiresApproval: true },
        ]),
        approver: () => {
          asked += 1;
          return answer;
        },
      });
      return { ex, asked: () => asked };
    };
    for (const [answer, expected] of [['once', 2] as const, [true, 1] as const]) {
      const { ex, asked } = make(answer);
      expect((await ex.execute('write', { path: 'a.txt', content: '1' })).ok).toBe(true);
      expect((await ex.execute('write', { path: 'a.txt', content: '2' })).ok).toBe(true);
      expect(asked()).toBe(expected);
    }
  });

  it('returns an error for unknown tools', async () => {
    const r = await executor.execute('nonexistent', {});
    expect(r.ok).toBe(false);
    expect(r.error).toContain('Unknown tool');
  });

  it('BUILTIN_TOOLS has six entries', () => {
    expect(BUILTIN_TOOLS).toHaveLength(6);
  });

  it('edit keeps $ sequences in newText literal', async () => {
    await writeFile(join(root, 'run.sh'), 'echo X; done\n');
    const r = await executor.execute('edit', { path: 'run.sh', oldText: 'X', newText: "$$PID $'\\n' $&" });
    expect(r.ok).toBe(true);
    expect(await readFile(join(root, 'run.sh'), 'utf8')).toBe("echo $$PID $'\\n' $&; done\n");
  });

  it('edit refuses an empty oldText', async () => {
    await writeFile(join(root, 'a.txt'), 'abc');
    const r = await executor.execute('edit', { path: 'a.txt', oldText: '', newText: 'Z', replaceAll: true });
    expect(r.ok).toBe(false);
    expect(await readFile(join(root, 'a.txt'), 'utf8')).toBe('abc');
  });

  it('grep and search skip files a deny rule protects', async () => {
    await writeFile(join(root, '.env'), 'API_KEY=hunter2');
    await writeFile(join(root, 'notes.txt'), 'API_KEY goes in .env');
    const guarded = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend: new NullSandbox() }),
      permissions: new PermissionEngine([
        { name: 'deny-env', effect: 'deny', kind: 'file', match: '**/.env' },
        ...permissivePolicy(),
      ]),
    });
    const grep = await guarded.execute('grep', { pattern: 'API_KEY' });
    expect(grep.output).toContain('notes.txt');
    expect(grep.output).not.toContain('hunter2');
    const search = await guarded.execute('search', { pattern: '**' });
    expect(search.output).not.toContain('.env');
  });
});
