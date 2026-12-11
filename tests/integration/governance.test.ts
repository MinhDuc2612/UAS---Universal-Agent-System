/**
 * UAS — Kill switch (SG-016), file classification (SG-013), project execution
 * modes (SE-011). Real runtime, mock model, temp dirs only.
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createRuntime, guardedFetch, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { ToolExecutor, type Tool } from '../../src/runtime/tool-executor.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { FileClassifier, registerClassifier } from '../../src/security/classification.js';
import { DlpFilter } from '../../src/security/dlp.js';
import { KillSwitch, KillSwitchEngaged } from '../../src/security/kill-switch.js';
import { createPolicyEngine } from '../../src/security/policy-engine.js';
import { ResidencyGuard } from '../../src/security/residency.js';
import { Sandbox, type SandboxBackend } from '../../src/security/sandbox.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-gov-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

describe('SG-016 kill switch', () => {
  /** A tool that ignores cancellation and takes 10 s. */
  const stubborn: Tool = {
    name: 'slow',
    description: 'slow',
    parameters: { type: 'object', properties: {} },
    operation: () => ({ kind: 'tool', target: 'slow' }),
    execute: () => new Promise((r) => setTimeout(() => r({ ok: true, output: 'late' }), 10_000).unref()),
  };

  it('stops a running agent within 1 s from another process, refuses new runs, and resumes after release', async () => {
    const home = join(root, 'home');
    const audit = new AuditLog({ dir: join(root, 'audit') });
    let runtime: UasRuntime | undefined;
    try {
      runtime = createRuntime({
        provider: mockProvider({
          responses: [toolCallResponse('c1', 'slow', {}), textResponse('resumed ok')],
        }),
        cwd: root,
        storage: createStorage({ backend: 'memory' }),
        audit,
        killSwitch: new KillSwitch({ dir: home, audit, pollMs: 100 }),
      });
      const rt = runtime;
      const tool = new ToolExecutor({
        root,
        sandbox: new Sandbox({ root }),
        permissions: rt.policy,
        tools: [stubborn],
      });
      const session = rt.sessions.createSession({});
      const started = Date.now();
      const running = rt.runTask({ task: 'do slow work', sessionId: session.id, executor: tool });
      // "Another process": a separate KillSwitch on the same home dir.
      setTimeout(() => new KillSwitch({ dir: home, audit }).engage('admin', 'incident 42'), 150);
      const result = await running;
      expect(Date.now() - started).toBeLessThan(1000);
      expect(result.stopReason).toBe('cancelled');
      // State kept: the tool call and its (cancelled) result are in the session.
      const kept = rt.sessions.getSession(session.id)!.messages;
      expect(kept.map((m) => m.role)).toEqual(['user', 'assistant', 'tool']);

      await expect(rt.runTask({ task: 'again' })).rejects.toBeInstanceOf(KillSwitchEngaged);
      expect(rt.killSwitch.release('admin')).toBe(true);
      const resumed = await rt.runTask({ task: 'continue', sessionId: session.id });
      expect(resumed.finalText).toBe('resumed ok');
      const actions = audit.query({ action: ['killswitch.engage', 'killswitch.abort', 'killswitch.release'] });
      expect(actions.map((e) => e.action)).toEqual(['killswitch.engage', 'killswitch.abort', 'killswitch.release']);
      expect(actions[0]).toMatchObject({ actor: 'admin', context: { reason: 'incident 42' } });
    } finally {
      runtime?.close();
    }
  });

  it('passes the abort to running commands so the process is killed', async () => {
    let seen: AbortSignal | undefined;
    const backend: SandboxBackend = {
      name: 'fake',
      isAvailable: () => true,
      run: (_cmd, opts) => {
        seen = opts.signal;
        return new Promise((resolve) =>
          opts.signal?.addEventListener('abort', () => resolve({ stdout: '', stderr: 'killed', exitCode: 137 }))
        );
      },
    };
    const exec = new ToolExecutor({
      root,
      sandbox: new Sandbox({ root, backend }),
      permissions: createPolicyEngine({
        cwd: root,
        globalDir: join(root, 'g'),
        layers: [{ name: 't', policy: { permissions: [{ name: 'c', effect: 'allow', kind: 'command' }] } }],
      }),
    });
    const ac = new AbortController();
    const done = exec.execute('bash', { command: 'sleep 100' }, ac.signal);
    ac.abort();
    await done;
    expect(seen?.aborted).toBe(true);
  });
});

describe('SG-013 file classification', () => {
  it('stores levels per file, uses rules, and audits every change', () => {
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const c = new FileClassifier({ root, audit });
    expect(c.levelOf('src/a.ts')).toBe('internal');
    mkdirSync(join(root, '.uas'), { recursive: true });
    writeFileSync(
      join(root, '.uas', 'classification.json'),
      JSON.stringify({
        rules: [
          { match: 'keys/**', level: 'secret' },
          { match: 'docs/**', level: 'public' },
        ],
      })
    );
    expect(c.levelOf('keys/prod.pem')).toBe('secret');
    expect(c.levelOf(join(root, 'docs/readme.md'))).toBe('public');
    c.set('docs/plan.md', 'confidential', 'alice');
    expect(c.levelOf('docs/plan.md')).toBe('confidential');
    expect(audit.query({ action: 'classification.change' })[0]).toMatchObject({
      actor: 'alice',
      target: 'docs/plan.md',
      context: { from: 'public', to: 'confidential' },
    });
  });

  it('sees a new secret file at once (no scan cache window)', () => {
    mkdirSync(join(root, '.uas'), { recursive: true });
    writeFileSync(
      join(root, '.uas', 'classification.json'),
      JSON.stringify({ rules: [{ match: 'keys/**', level: 'secret' }] })
    );
    mkdirSync(join(root, 'keys', 'deep'), { recursive: true });
    const c = new FileClassifier({ root });
    const line = 'PRIVATE KEY MATERIAL 0123456789';
    expect(c.leaks(line)).toEqual([]); // primes the directory listings
    writeFileSync(join(root, 'keys', 'deep', 'new.pem'), `${line}\n`);
    expect(c.leaks(`look: ${line}`)).toEqual([{ path: 'keys/deep/new.pem', level: 'secret' }]);
    rmSync(join(root, 'keys', 'deep', 'new.pem'));
    expect(c.leaks(line)).toEqual([]);
  });

  it('permission rules can match a classification level', () => {
    const c = new FileClassifier({ root });
    c.set('vault/token.txt', 'secret');
    const policy = createPolicyEngine({
      cwd: root,
      globalDir: join(root, 'g'),
      classify: (p) => c.levelOf(p),
      layers: [
        {
          name: 'org',
          policy: {
            permissions: [
              { name: 'files', effect: 'allow', kind: 'file' },
              { name: 'no-secret-read', effect: 'deny', kind: 'file', classification: ['secret'] },
            ],
          },
        },
      ],
    });
    expect(policy.evaluate({ kind: 'file', target: 'vault/token.txt', action: 'read' }).decision).toBe('deny');
    expect(policy.evaluate({ kind: 'file', target: 'src/a.ts', action: 'read' }).decision).toBe('allow');
  });

  it('secret file text never goes to a cloud model; local models are fine; confidential follows config', async () => {
    const audit = new AuditLog({ dir: join(root, 'audit') });
    mkdirSync(join(root, 'vault'));
    writeFileSync(join(root, 'vault', 'db.txt'), 'DATABASE_PASSWORD_LINE=correct-horse-battery\nok\n');
    writeFileSync(join(root, 'plan.md'), 'Q3 acquisition target is Example Corp\n');
    const c = new FileClassifier({ root, audit });
    c.set('vault/db.txt', 'secret');
    c.set('plan.md', 'confidential');
    const unregister = registerClassifier(c);
    const sent: string[] = [];
    const inner = async (url: string): Promise<Response> => {
      sent.push(url);
      return new Response('{}');
    };
    const fetch = guardedFetch(
      new ResidencyGuard({ allowedEndpoints: ['https://cloud.example'] }),
      new DlpFilter({}),
      inner
    );
    const body = (text: string) => ({ method: 'POST', body: JSON.stringify({ messages: [{ content: text }] }) });
    try {
      await expect(
        fetch('https://cloud.example/v1', body('file says: DATABASE_PASSWORD_LINE=correct-horse-battery'))
      ).rejects.toMatchObject({ message: expect.stringContaining('vault/db.txt: secret') });
      await expect(
        fetch('https://cloud.example/v1', body('Q3 acquisition target is Example Corp'))
      ).rejects.toMatchObject({
        message: expect.stringContaining('plan.md: confidential'),
      });
      await fetch('http://127.0.0.1:11434/api/chat', body('DATABASE_PASSWORD_LINE=correct-horse-battery'));
      await fetch('https://cloud.example/v1', body('nothing classified here at all'));
      expect(sent).toEqual(['http://127.0.0.1:11434/api/chat', 'https://cloud.example/v1']);
      expect(audit.query({ action: 'classification.block' })).toHaveLength(2);
    } finally {
      unregister();
    }
    // Config may allow confidential (never secret) to the cloud.
    const lenient = new FileClassifier({ root, confidentialToCloud: true });
    expect(lenient.leaks('Q3 acquisition target is Example Corp')).toEqual([]);
    expect(lenient.leaks('DATABASE_PASSWORD_LINE=correct-horse-battery')).toEqual([
      { path: 'vault/db.txt', level: 'secret' },
    ]);
  });
});

describe('SE-011 project execution modes', () => {
  const allowAll = {
    name: 'runtime',
    policy: {
      permissions: [
        { name: 'f', effect: 'allow' as const, kind: 'file' as const },
        { name: 'c', effect: 'allow' as const, kind: 'command' as const },
        { name: 'n', effect: 'allow' as const, kind: 'network' as const },
      ],
    },
  };

  it('a project mode tightens gating; most restrictive wins; approvals stick for the run', () => {
    const permissive = createPolicyEngine({ cwd: root, globalDir: join(root, 'g'), layers: [allowAll] });
    expect(permissive.effective.mode).toBe('permissive');
    expect(permissive.evaluate({ kind: 'command', target: 'ls', action: 'execute' }).decision).toBe('allow');

    mkdirSync(join(root, '.uas'), { recursive: true });
    writeFileSync(join(root, '.uas', 'policy.json'), JSON.stringify({ mode: 'standard' }));
    const standard = createPolicyEngine({ cwd: root, globalDir: join(root, 'g'), layers: [allowAll] });
    expect(standard.evaluate({ kind: 'command', target: 'ls', action: 'execute' }).decision).toBe('approval-required');
    expect(standard.evaluate({ kind: 'file', target: 'a.ts', action: 'write' }).decision).toBe('allow');
    standard.approve('command', 'ls', 'execute');
    expect(standard.evaluate({ kind: 'command', target: 'ls', action: 'execute' }).decision).toBe('allow');

    // A user-level "strict" beats the project's "standard".
    mkdirSync(join(root, 'g'), { recursive: true });
    writeFileSync(join(root, 'g', 'policy.json'), JSON.stringify({ mode: 'strict' }));
    const strict = createPolicyEngine({ cwd: root, globalDir: join(root, 'g'), layers: [allowAll] });
    expect(strict.effective.mode).toBe('strict');
    expect(strict.evaluate({ kind: 'file', target: 'a.ts', action: 'write' }).decision).toBe('approval-required');
    expect(strict.evaluate({ kind: 'file', target: 'a.ts', action: 'read' }).decision).toBe('allow');
    expect(strict.evaluate({ kind: 'network', target: 'example.com' }).decision).toBe('deny');
  });

  it('strict mode makes the sandbox stricter: short timeout, no env passthrough', async () => {
    const calls: { timeoutMs?: number; env?: Record<string, string> }[] = [];
    const backend: SandboxBackend = {
      name: 'fake',
      isAvailable: () => true,
      run: async (_c, opts) => {
        calls.push({
          ...(opts.timeoutMs !== undefined ? { timeoutMs: opts.timeoutMs } : {}),
          ...(opts.env ? { env: opts.env } : {}),
        });
        return { stdout: '', stderr: '', exitCode: 0 };
      },
    };
    mkdirSync(join(root, '.uas'), { recursive: true });
    writeFileSync(join(root, '.uas', 'policy.json'), JSON.stringify({ mode: 'strict' }));
    const rt = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit: new AuditLog({ dir: join(root, 'audit') }),
      sandboxBackend: backend,
      approver: async () => true,
      killSwitch: new KillSwitch({ dir: join(root, 'home') }),
    });
    try {
      await rt.executor.execute('bash', { command: 'echo hi', timeoutMs: 600_000 });
      expect(calls).toEqual([{ timeoutMs: 60_000 }]);
    } finally {
      rt.close();
    }
  });
});
