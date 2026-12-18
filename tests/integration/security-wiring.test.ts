/**
 * The security modules are live in the real runtime (audit 2026-12-05: they
 * were library-only). Each test goes through `createRuntime` / the real
 * provider router, with a scripted model and no network.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { loadConfig, type UasConfig } from '../../src/infrastructure/config/index.js';
import type { ChatResponse } from '../../src/intelligence/providers/interface.js';
import type { InferenceEngine } from '../../src/runtime/agent-loop.js';
import { buildProviderRouter, createRuntime, guardedFetch, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import type { Approver } from '../../src/runtime/tool-executor.js';
import { AuditLog, readAuditLog } from '../../src/security/audit-log.js';
import { DlpFilter } from '../../src/security/dlp.js';
import { ResidencyGuard } from '../../src/security/residency.js';

type Call = { readonly name: string; readonly input: Record<string, unknown> };

/** A model that asks for the given tool calls, one turn each, then says "done". */
function scripted(...turns: Call[][]): InferenceEngine & { calls: number } {
  const engine = {
    calls: 0,
    async chat(): Promise<ChatResponse> {
      const tools = turns[engine.calls++] ?? [];
      return {
        model: 'mock',
        content:
          tools.length > 0
            ? tools.map((t, i) => ({ type: 'toolCall' as const, id: `c${engine.calls}-${i}`, ...t }))
            : [{ type: 'text' as const, text: 'done' }],
        stopReason: tools.length > 0 ? 'toolCall' : 'end',
        usage: { inputTokens: 10, outputTokens: 5 },
      };
    },
  };
  return engine;
}

const roots: string[] = [];
const runtimes: UasRuntime[] = [];
afterEach(() => {
  for (const r of runtimes.splice(0)) r.close();
  for (const d of roots.splice(0)) rmSync(d, { recursive: true, force: true });
  vi.unstubAllEnvs();
});

function project(policy?: unknown): string {
  const root = mkdtempSync(join(tmpdir(), 'uas-wiring-'));
  roots.push(root);
  if (policy !== undefined) {
    mkdirSync(join(root, '.uas'));
    writeFileSync(join(root, '.uas', 'policy.json'), JSON.stringify(policy));
  }
  return root;
}

function configFor(root: string): UasConfig {
  return { ...loadConfig({ cwd: root, env: {}, globalDir: join(root, 'no-global') }), homeDir: join(root, 'home') };
}

function runtimeAt(root: string, provider: InferenceEngine, approver?: Approver): UasRuntime {
  const runtime = createRuntime({
    provider,
    cwd: root,
    config: configFor(root),
    storage: createStorage({ backend: 'memory' }),
    memoryRoot: join(root, 'mem'),
    ...(approver !== undefined ? { approver } : {}),
  });
  runtimes.push(runtime);
  return runtime;
}

describe('security modules are wired into the runtime', () => {
  it('enforces a one-rule project policy.json, and audits + traces every tool call', async () => {
    const root = project({ permissions: [{ name: 'no-secret', effect: 'deny', kind: 'file', match: 'secret.txt' }] });
    writeFileSync(join(root, 'secret.txt'), 'top secret');
    writeFileSync(join(root, 'ok.txt'), 'fine');
    const runtime = runtimeAt(
      root,
      scripted([{ name: 'read', input: { path: 'secret.txt' } }], [{ name: 'read', input: { path: 'ok.txt' } }])
    );

    const result = await runtime.runTask({ task: 'read both', model: 'mock' });
    expect(result.ok).toBe(true);

    const calls = readAuditLog(join(root, '.uas', 'audit', 'audit.jsonl')).filter((e) => e.action === 'tool.call');
    expect(calls.map((e) => [e.context?.['input'], e.outcome])).toEqual([
      [{ path: 'secret.txt' }, 'error'],
      [{ path: 'ok.txt' }, 'ok'], // a one-rule file does not deny everything else
    ]);
    expect(String(calls[0]?.context?.['error'])).toContain('Denied by policy');

    const traces = readdirSync(join(root, '.uas', 'traces')).filter((f) => f.endsWith('.jsonl'));
    expect(traces).toHaveLength(1);
    expect(readFileSync(join(root, '.uas', 'traces', traces[0] ?? ''), 'utf8')).toContain('"run.end"');
    // Local run data is git-ignored where it is written.
    expect(readFileSync(join(root, '.uas', 'traces', '.gitignore'), 'utf8')).toBe('*\n');
    expect(readFileSync(join(root, '.uas', 'audit', '.gitignore'), 'utf8')).toBe('*\n');
  });

  it('asks before a write to package.json, and denies it when nobody can answer', async () => {
    const root = project();
    const write = { name: 'write', input: { path: 'package.json', content: '{}' } };

    await runtimeAt(root, scripted([write])).runTask({ task: 'x', model: 'mock' });
    expect(existsSync(join(root, 'package.json'))).toBe(false);

    const asked: string[] = [];
    const approver: Approver = (op) => {
      asked.push(op.target);
      return true;
    };
    await runtimeAt(root, scripted([write]), approver).runTask({ task: 'x', model: 'mock' });
    expect(asked).toEqual(['package.json']);
    expect(readFileSync(join(root, 'package.json'), 'utf8')).toBe('{}');
  });

  it('stops a run at the policy.json call limit', async () => {
    const root = project({ resourceLimits: { maxCalls: 1 } });
    const model = scripted([{ name: 'read', input: { path: 'a.txt' } }], [{ name: 'read', input: { path: 'a.txt' } }]);

    const result = await runtimeAt(root, model).runTask({ task: 'x', model: 'mock' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain('Budget limit reached');
    expect(model.calls).toBe(1);
  });

  it('blocks a cloud model call that carries a secret, before any network, with a readable error', async () => {
    const root = project();
    vi.stubEnv('ANTHROPIC_API_KEY', 'test-key');
    const config: UasConfig = {
      ...configFor(root),
      providers: { anthropic: { enabled: true, baseUrl: 'https://api.anthropic.invalid' } },
    };
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const runtime = createRuntime({
      provider: buildProviderRouter(config, audit),
      cwd: root,
      config,
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'mem'),
      audit,
    });
    runtimes.push(runtime);
    const awsKey = 'AKIA' + 'IOSFODNN7EXAMPLE'; // split so repo secret scanners stay quiet

    const result = await runtime.runTask({ task: `deploy with ${awsKey}`, model: 'claude-sonnet-4-5' });
    expect(result.ok).toBe(false);
    expect(result.error).toContain(
      'DLP blocked a call to https://api.anthropic.invalid: the conversation holds secret'
    );
    expect(audit.all.some((e) => e.action === 'dlp.decision' && e.outcome === 'block')).toBe(true);
  });

  it('redacts what "dlp" says, and refuses an endpoint nobody configured', async () => {
    const sent: string[] = [];
    const inner = async (_url: string, init?: { body?: string }): Promise<Response> => {
      sent.push(init?.body ?? '');
      return new Response('{}');
    };
    const fetch = guardedFetch(
      new ResidencyGuard({ allowedEndpoints: ['https://cloud.example'] }),
      new DlpFilter({ policy: { actions: { email: 'redact' } } }),
      inner
    );

    await fetch('https://cloud.example/v1', {
      method: 'POST',
      body: JSON.stringify({ text: 'mail bob@corp.example' }),
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]).not.toContain('bob@corp.example');

    await expect(fetch('https://evil.example/v1', { method: 'POST', body: '{}' })).rejects.toMatchObject({
      message: expect.stringContaining('evil.example'),
    });
    expect(sent).toHaveLength(1);
  });
});
