/**
 * UAS — Phase 5 orchestration: adversarial verification (RT-010), code review
 * pipeline (SE-010), TDD loop (SE-009), coordination (RT-011), replay (RT-014).
 */
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { readTrace } from '../../src/infrastructure/observability/tracer.js';
import { createRuntime } from '../../src/runtime/factory.js';
import {
  adversarialVerify,
  dedupe,
  parseFindings,
  reviewPipeline,
} from '../../src/runtime/orchestration/code-review.js';
import {
  CoordinationError,
  Mailbox,
  acceptHandoff,
  createHandoff,
  delegate,
  handOff,
} from '../../src/runtime/orchestration/coordination.js';
import { reconstruct, replay } from '../../src/runtime/orchestration/replay.js';
import { tddLoop } from '../../src/runtime/orchestration/tdd.js';
import type { SubAgentRunner } from '../../src/runtime/orchestration/types.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-orch5-'));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

const says = (...outputs: string[]): SubAgentRunner => {
  let i = 0;
  return { run: async () => ({ ok: true, output: outputs[Math.min(i++, outputs.length - 1)]! }) };
};
const finding = { severity: 'high' as const, title: 'SQL injection', file: 'db.ts', line: 3, reviewers: ['security'] };

describe('RT-010 adversarial verification (default refuted)', () => {
  it('needs every verifier to confirm', async () => {
    expect((await adversarialVerify(finding, 'diff', [says('CONFIRMED: real'), says('CONFIRMED: yes')])).status).toBe(
      'confirmed'
    );
    expect((await adversarialVerify(finding, 'diff', [says('CONFIRMED: real'), says('REFUTED: escaped')])).status).toBe(
      'refuted'
    );
    expect((await adversarialVerify(finding, 'diff', [says('maybe? hard to say')])).status).toBe('refuted');
    const broken: SubAgentRunner = { run: async () => Promise.reject(new Error('down')) };
    const r = await adversarialVerify(finding, 'diff', [broken]);
    expect(r).toMatchObject({ status: 'refuted', votes: [{ verdict: 'refuted' }] });
    expect((await adversarialVerify(finding, 'diff', [])).status).toBe('refuted');
  });
});

describe('SE-010 code review orchestration', () => {
  it('parses, dedupes, keeps the top severity and all reviewers', () => {
    expect(parseFindings('no json here', 'x')).toEqual([]);
    expect(parseFindings('[{"severity":"bogus","title":"t"},{"severity":"low","title":""}]', 'x')).toEqual([]);
    const a = parseFindings('[{"severity":"medium","title":"SQL  injection!","file":"db.ts","line":3}]', 'correctness');
    const b = parseFindings('Here: [{"severity":"high","title":"sql injection","file":"db.ts","line":3}]', 'security');
    const d = dedupe([...a, ...b]);
    expect(d).toHaveLength(1);
    expect(d[0]).toMatchObject({ severity: 'high', reviewers: ['correctness', 'security'] });
  });

  it('runs reviewers in parallel, then verifies HIGH/CRITICAL only', async () => {
    const reviewer: SubAgentRunner = {
      async run(task) {
        if (task.includes('for security')) {
          return {
            ok: true,
            output:
              '[{"severity":"critical","title":"hardcoded key","file":"a.ts","line":1},' +
              '{"severity":"high","title":"weak hash","file":"a.ts","line":9}]',
          };
        }
        if (task.includes('for correctness'))
          return { ok: true, output: '[{"severity":"low","title":"typo","file":"a.ts"}]' };
        if (task.includes('for performance')) return { ok: false, output: '', error: 'timeout' };
        return { ok: true, output: '[]' };
      },
    };
    const verifier: SubAgentRunner = {
      run: async (prompt) => ({
        ok: true,
        output: prompt.includes('hardcoded key') ? 'CONFIRMED: key in source' : 'REFUTED: sha256 is fine',
      }),
    };
    const r = await reviewPipeline({ diff: '+const KEY = "x"', reviewer, verifiers: [verifier, verifier] });
    expect(r.raw).toBe(3);
    expect(r.failedReviewers).toEqual(['performance']);
    expect(r.findings.map((f) => [f.title, f.status])).toEqual([
      ['hardcoded key', 'confirmed'],
      ['typo', 'unverified'],
    ]);
    expect(r.refuted.map((f) => f.title)).toEqual(['weak hash']);
  });
});

describe('SE-009 TDD loop', () => {
  function project(passAfterImpl: number) {
    let impls = 0;
    let testsWritten = false;
    const runner: SubAgentRunner = {
      async run(task) {
        if (task.includes('(red)')) testsWritten = true;
        else impls++;
        return { ok: true, output: 'done' };
      },
    };
    const runTests = async () => ({
      ok: testsWritten && impls >= passAfterImpl,
      output: testsWritten && impls >= passAfterImpl ? 'all pass' : 'FAIL: expected 2 got undefined',
    });
    return { runner, runTests };
  }

  it('red → green (after a retry) → verify', async () => {
    const seen: string[] = [];
    const r = await tddLoop({
      feature: 'add()',
      ...project(2),
      onPhase: (p) => seen.push(`${p.phase}:${p.testsPassed}`),
    });
    expect(r.ok).toBe(true);
    expect(seen).toEqual(['red:false', 'green:false', 'green:true', 'verify:true']);
  });

  it('refuses a red phase whose tests already pass, and stops after max rounds', async () => {
    const always = { runner: says('ok'), runTests: async () => ({ ok: true, output: 'pass' }) };
    expect((await tddLoop({ feature: 'x', ...always })).error).toContain('already pass');
    const never = await tddLoop({ feature: 'x', ...project(99), maxFixRounds: 2 });
    expect(never).toMatchObject({ ok: false });
    expect(never.error).toContain('after 2 attempts');
  });
});

describe('RT-011 coordination', () => {
  it('structured messages, threads, and validation', () => {
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const box = new Mailbox(audit);
    const q = box.send({ from: 'planner', to: 'coder', kind: 'request', body: 'build it' });
    box.send({ from: 'coder', to: 'planner', kind: 'response', body: 'ok', replyTo: q.id });
    box.send({ from: 'x', to: 'coder', kind: 'note', body: 'fyi' });
    expect(box.inbox('coder').map((m) => m.kind)).toEqual(['request', 'note']);
    expect(box.thread(q.id).map((m) => m.from)).toEqual(['planner', 'coder']);
    expect(() => box.send({ from: 'a', to: 'b', kind: 'note', body: '', replyTo: 'nope' })).toThrow(CoordinationError);
    expect(() => box.send({ from: '', to: 'b', kind: 'note', body: '' })).toThrow(CoordinationError);
    expect(audit.query({ action: 'agent.message' })).toHaveLength(3);
  });

  it('delegation contracts are checked before and after', async () => {
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const box = new Mailbox(audit);
    const contract = {
      from: 'lead',
      to: 'tester',
      task: 'count tests',
      output: { count: 'number', files: 'array' },
    } as const;
    const good = await delegate(contract, says('Sure: {"count": 3, "files": ["a.test.ts"]}'), box, audit);
    expect(good).toMatchObject({ ok: true, output: { count: 3 }, violations: [] });
    expect(good.response?.replyTo).toBe(good.request.id);
    const bad = await delegate(contract, says('{"count": "three"}'), box, audit);
    expect(bad.violations).toEqual(['field "count" is string, want number', 'missing field "files"']);
    expect((await delegate(contract, says('no json'), box)).violations).toEqual(['reply is not a JSON object']);
    await expect(delegate({ ...contract, to: 'lead' }, says('{}'), box)).rejects.toThrow(/delegate to itself/);
    await expect(delegate({ ...contract, output: {} }, says('{}'), box)).rejects.toThrow(/at least one field/);
    expect(audit.query({ action: 'agent.delegate' }).map((e) => e.outcome)).toEqual(['ok', 'violation']);
  });

  it('handoffs are verified by hash', () => {
    const audit = new AuditLog({ dir: join(root, 'audit') });
    const box = new Mailbox();
    const h = createHandoff('coder', 'reviewer', 'PR ready', { branch: 'f', files: ['a.ts'], meta: { b: 1, a: 2 } });
    const msg = handOff(h, box);
    expect(acceptHandoff(msg, 'reviewer', audit).state['branch']).toBe('f');
    expect(() => acceptHandoff(msg, 'someone-else', audit)).toThrow(CoordinationError);
    const tampered = handOff({ ...h, state: { ...h.state, branch: 'evil' } }, box);
    expect(() => acceptHandoff(tampered, 'reviewer', audit)).toThrow(/failed verification/);
    // Key order does not change the hash.
    expect(createHandoff('a', 'b', '', { x: 1, y: 2 }).sha256).toBe(createHandoff('a', 'b', '', { y: 2, x: 1 }).sha256);
    expect(audit.query({ action: 'agent.handoff' }).map((e) => e.outcome)).toEqual(['ok', 'denied', 'denied']);
  });
});

describe('RT-014 execution replay', () => {
  it('rebuilds a run from its trace and re-runs it with no side effects', async () => {
    const runtime = createRuntime({
      provider: mockProvider({
        responses: [
          toolCallResponse('c1', 'write', { path: 'out.txt', content: 'hello' }),
          toolCallResponse('c2', 'read', { path: 'out.txt' }),
          textResponse('wrote and read out.txt'),
        ],
      }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit: new AuditLog({ dir: join(root, 'audit') }),
    });
    try {
      const result = await runtime.runTask({ task: 'write then read' });
      expect(result.ok).toBe(true);
    } finally {
      runtime.close();
    }
    const traces = join(root, '.uas', 'traces');
    const file = readdirSync(traces).find((f) => f.endsWith('.jsonl'));
    const rec = reconstruct(readTrace(join(traces, file!)));
    expect(rec).toMatchObject({ task: 'write then read', ok: true });
    expect(rec.steps.map((s) => s.toolCalls.map((c) => c.tool))).toEqual([['write'], ['read'], []]);
    expect(rec.steps[1]!.toolCalls[0]!.output).toContain('hello');
    expect(rec.steps[2]!.text).toBe('wrote and read out.txt');

    rmSync(join(root, 'out.txt'));
    const again = await replay(rec);
    expect(again).toMatchObject({ finalText: 'wrote and read out.txt', iterations: 3, divergences: [] });
    expect(existsSync(join(root, 'out.txt'))).toBe(false); // nothing ran
  });
});
