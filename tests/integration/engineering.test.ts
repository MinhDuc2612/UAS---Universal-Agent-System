/**
 * UAS — Git ops + artifacts (SE-008), worktrees (RT-008), provenance (SG-020),
 * second-model review (SG-023). Temp git repos only.
 */
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ArtifactStore } from '../../src/engineering/artifacts.js';
import { git, GitOps, WorktreeManager } from '../../src/engineering/git.js';
import { fileProvenance, parseTrailers, provenanceFor, queryProvenance } from '../../src/engineering/provenance.js';
import { assessRisk, ReviewBlocked, ReviewGate } from '../../src/engineering/review.js';
import { createCli, type CliContext } from '../../src/control/cli/index.js';
import { loadConfig } from '../../src/infrastructure/config/index.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { UasApiServer } from '../../src/interop/api/server.js';
import { createRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import { AuditLog } from '../../src/security/audit-log.js';
import { IdentityStore } from '../../src/security/identity.js';
import { mockProvider, textResponse, toolCallResponse } from '../unit/runtime/mock-provider.js';

let root: string;
let audit: AuditLog;

async function initRepo(): Promise<GitOps> {
  await git(root, ['init', '-q', '-b', 'main']);
  for (const [k, v] of [
    ['user.email', 'test@example.com'],
    ['user.name', 'Test'],
    ['commit.gpgsign', 'false'],
    ['core.hooksPath', '/dev/null'],
  ]) {
    await git(root, ['config', k!, v!]);
  }
  writeFileSync(join(root, 'README.md'), '# demo\n');
  const repo = new GitOps(root, audit, 'alice');
  await repo.commit('initial');
  return repo;
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'uas-eng-'));
  audit = new AuditLog({ dir: join(root, '..', `${root.split('/').pop()}-audit`) });
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
  rmSync(join(root, '..', `${root.split('/').pop()}-audit`), { recursive: true, force: true });
});

const prov = provenanceFor('model-a', 'coder', 'sess-1', 'add a feature');
const reply = (o: unknown) => textResponse(JSON.stringify(o));

describe('SE-008 git operations', () => {
  it('branch, commit, diff, merge, rollback — all audited', async () => {
    const repo = await initRepo();
    await repo.branch('feature');
    await repo.checkout('feature');
    writeFileSync(join(root, 'a.txt'), 'one\n');
    expect(await repo.diff()).toBe(''); // untracked files are not in `git diff HEAD`
    const c1 = await repo.commit('add a', prov);
    expect(c1).toMatch(/^[0-9a-f]{40}$/);
    expect(await repo.commit('nothing')).toBeUndefined();
    await repo.checkout('main');
    expect(await repo.diff('main', 'feature')).toContain('+one');
    const m = await repo.merge('feature');
    expect(readFileSync(join(root, 'a.txt'), 'utf8')).toBe('one\n');
    await repo.rollback(c1!);
    expect(existsSync(join(root, 'a.txt'))).toBe(false);
    expect(m).not.toBe(c1);
    expect(audit.all.map((e) => e.action)).toEqual([
      'git.commit',
      'git.branch',
      'git.checkout',
      'git.commit',
      'git.checkout',
      'git.merge',
      'git.rollback',
    ]);
  });

  it('versions artifacts', () => {
    const store = new ArtifactStore(root, audit);
    store.save('report', 'v1 text', { kind: 'report' });
    const m2 = store.save('report', 'v2 text', { kind: 'report', session: 's' });
    expect(m2.version).toBe(2);
    expect(store.read('report')!.data.toString()).toBe('v2 text');
    expect(store.read('report', 1)!.data.toString()).toBe('v1 text');
    expect(store.list('report').map((m) => m.version)).toEqual([1, 2]);
    expect(store.list()).toHaveLength(1);
    expect(() => store.save('../evil', 'x', { kind: 'file' })).toThrow(/bad artifact name/);
    expect(store.list('../..')).toEqual([]);
    expect(audit.query({ action: 'artifact.save' })).toHaveLength(2);
  });
});

describe('SG-020 provenance', () => {
  it('trailers survive rebase, merge, and rename; queryable by file/commit/model/agent/session', async () => {
    const repo = await initRepo();
    await repo.branch('ai');
    await repo.checkout('ai');
    writeFileSync(join(root, 'gen.ts'), 'export const x = 1;\n');
    const original = (await repo.commit('ai: add gen', prov))!;
    await repo.checkout('main');
    writeFileSync(join(root, 'human.txt'), 'h\n');
    await repo.commit('human change');
    await git(root, ['rebase', '-q', 'main', 'ai']); // rewrites the AI commit
    const rebased = (await git(root, ['rev-parse', 'ai'])).trim();
    expect(rebased).not.toBe(original);
    await repo.checkout('main');
    await repo.merge('ai');
    await git(root, ['mv', 'gen.ts', 'renamed.ts']);
    await repo.commit('human rename');

    const byModel = await queryProvenance(root, { model: 'model-a' });
    expect(byModel.commits.map((c) => c.commit)).toEqual([rebased]);
    expect(byModel.commits[0]).toMatchObject({ agent: 'coder', session: 'sess-1', promptSha256: prov.promptSha256 });
    expect((await queryProvenance(root, { file: 'renamed.ts' })).commits.map((c) => c.commit)).toEqual([rebased]);
    expect((await queryProvenance(root, { commit: rebased })).commits).toHaveLength(1);
    expect((await queryProvenance(root, { session: 'other' })).commits).toHaveLength(0);
    expect(parseTrailers('plain message')).toBeUndefined();
  });
});

describe('SG-023 second-model review', () => {
  const config = { models: ['model-a', 'model-b'], maxLines: 5, paths: ['**/security/**'] };

  it('assesses risk by path and size', () => {
    const small = 'diff --git a/src/x.ts b/src/x.ts\n--- a/src/x.ts\n+++ b/src/x.ts\n+a\n-b\n';
    expect(assessRisk(small, config).highRisk).toBe(false);
    expect(assessRisk(small.replaceAll('src/x.ts', 'src/security/x.ts'), config).reasons[0]).toContain('security');
    expect(assessRisk(`${small}${'+l\n'.repeat(10)}`, config).reasons[0]).toContain('changed lines');
  });

  it('asks a different model; approve passes, reject or nonsense blocks; override needs admin + reason', async () => {
    const seen: string[] = [];
    const provider = mockProvider({
      responses: [
        reply({ decision: 'approve', rationale: 'fine' }),
        reply({ decision: 'reject', rationale: 'leaks a key' }),
        textResponse('looks good to me'),
        reply({ decision: 'reject', rationale: 'no' }),
        reply({ decision: 'reject', rationale: 'no' }),
      ],
      onCall: (r: ChatRequest) => void seen.push(r.model),
    });
    const gate = new ReviewGate({ config, provider, audit });
    const diff = 'diff --git a/src/security/k.ts b/src/security/k.ts\n+x\n';
    const ctx = { target: 'b', generator: 'model-a', actor: 'alice' };
    expect((await gate.check(diff, ctx)).allowed).toBe(true);
    expect((await gate.check(diff, ctx)).allowed).toBe(false);
    expect((await gate.check(diff, ctx)).review?.decision).toBe('reject'); // unclear = reject
    expect(seen).toEqual(['model-b', 'model-b', 'model-b']); // never the generating model
    const dev = await gate.check(diff, { ...ctx, override: { actor: 'bob', role: 'developer', reason: 'trust me' } });
    expect(dev.allowed).toBe(false);
    const adm = await gate.check(diff, { ...ctx, override: { actor: 'root', role: 'admin', reason: 'hotfix INC-42' } });
    expect(adm).toMatchObject({ allowed: true, overridden: true });
    expect(audit.query({ action: 'review.second-model' }).map((e) => e.outcome)).toEqual([
      'approve',
      'reject',
      'reject',
      'reject',
      'reject',
    ]);
    expect(audit.query({ action: 'review.override' }).map((e) => [e.actor, e.outcome])).toEqual([
      ['bob', 'denied'],
      ['root', 'ok'],
    ]);
    // Only the generating model configured: no independent reviewer, so it blocks.
    const lone = new ReviewGate({ config: { ...config, models: ['model-a'] }, provider, audit });
    expect((await lone.check(diff, ctx)).review?.rationale).toContain('no independent reviewer');
  });
});

describe('RT-008 runs in an isolated worktree', () => {
  function runtimeWith(responses: ReturnType<typeof textResponse>[], models: string[] = []) {
    return createRuntime({
      provider: mockProvider({ responses }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit,
      config: loadConfig({
        cwd: root,
        globalDir: join(root, 'no-global'),
        env: {},
        session: { homeDir: join(root, '.home'), review: { models, maxLines: 400, paths: ['**/security/**'] } },
      }),
    });
  }

  it('commits with provenance, merges back, cleans up', async () => {
    await initRepo();
    const runtime = runtimeWith([
      toolCallResponse('c1', 'write', { path: 'src/feature.ts', content: 'export const f = 1;\n' }),
      textResponse('done'),
    ]);
    try {
      const result = await runtime.runTask({ task: 'add feature', model: 'model-a', worktree: true, actor: 'alice' });
      expect(result.worktree).toMatchObject({ merged: true });
      expect(readFileSync(join(root, 'src', 'feature.ts'), 'utf8')).toBe('export const f = 1;\n');
      expect(await runtime.worktrees.list()).toEqual([]);
      const { commits } = await queryProvenance(root, { file: 'src/feature.ts' });
      expect(commits[0]).toMatchObject({ model: 'model-a', agent: 'uas', commit: result.worktree!.commit });
      expect(fileProvenance(root, { model: 'model-a' }).map((f) => f.file)).toEqual(['src/feature.ts']);
      expect(runtime.artifacts.read('patch-uas')!.data.toString()).toContain('+export const f = 1;');
      expect(audit.query({ action: 'provenance.record' })[0]).toMatchObject({ actor: 'alice' });
      expect((await git(root, ['status', '--porcelain'])).trim()).toBe(''); // .uas/ stays out of git
    } finally {
      runtime.close();
    }
  });

  it('a high-risk change with no independent reviewer stays on its branch until an admin overrides', async () => {
    await initRepo();
    const runtime = runtimeWith([
      toolCallResponse('c1', 'write', { path: 'src/security/token.ts', content: 'export const t = 1;\n' }),
      textResponse('done'),
    ]);
    const storage = createStorage({ backend: 'memory' });
    const identity = new IdentityStore({ storage, audit });
    const org = identity.createOrg('Acme');
    const admin = identity.createApiKey(identity.createUser({ name: 'a', role: 'admin', orgId: org.id }).id).key;
    const server = new UasApiServer({ runtime, identity });
    const base = server.baseUrl(await server.listen());
    const call = (path: string, body?: unknown) =>
      fetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: { authorization: `Bearer ${admin}`, 'content-type': 'application/json' },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
    try {
      const result = await runtime.runTask({ task: 'rotate tokens', model: 'model-a', worktree: true });
      expect(result.worktree).toMatchObject({ merged: false });
      expect(result.worktree!.blocked).toContain('no independent reviewer');
      expect(existsSync(join(root, 'src', 'security', 'token.ts'))).toBe(false);
      const id = result.worktree!.id;
      const listed = (await (await call('/api/v1/admin/worktrees')).json()) as { worktrees: { id: string }[] };
      expect(listed.worktrees.map((w) => w.id)).toEqual([id]);
      expect((await call(`/api/v1/admin/worktrees/${id}/merge`, {})).status).toBe(409);
      const ok = await call(`/api/v1/admin/worktrees/${id}/merge`, { override: 'reviewed by hand, INC-7' });
      expect(ok.status).toBe(200);
      expect(existsSync(join(root, 'src', 'security', 'token.ts'))).toBe(true);
      expect(audit.query({ action: 'review.override' })[0]).toMatchObject({ outcome: 'ok' });
      const pv = (await (await call('/api/v1/admin/provenance?model=model-a')).json()) as { commits: unknown[] };
      expect(pv.commits).toHaveLength(1);
    } finally {
      await server.close();
      runtime.close();
    }
  });

  it('CLI --override is an admin override only on a machine with no org policy', async () => {
    await initRepo();
    const runtime = runtimeWith([]);
    const wt = await runtime.worktrees.create('w1');
    writeFileSync(join(wt.path, 'big.txt'), 'x\n'.repeat(500));
    await runtime.worktrees.commit(wt, 'big change', prov);
    const err: string[] = [];
    const ctx = (orgPolicy: { publicKey?: string }): CliContext => ({
      cwd: root,
      config: { ...runtime.config, orgPolicy },
      out: () => undefined,
      err: (line) => err.push(line),
      runtime,
    });
    const cli = createCli();
    try {
      expect(await cli.execute('worktree', ['merge', 'w1', '--override', 'hotfix'], ctx({ publicKey: 'PEM' }))).toBe(1);
      expect(err.join('\n')).toContain('Ask an org admin to merge it');
      expect(await runtime.worktrees.get('w1')).toBeDefined();
      expect(await cli.execute('worktree', ['merge', 'w1', '--override', 'hotfix'], ctx({}))).toBe(0);
      expect(existsSync(join(root, 'big.txt'))).toBe(true);
      expect(audit.query({ action: 'review.override' }).map((e) => e.outcome)).toEqual(['denied', 'ok']);
    } finally {
      runtime.close();
    }
  });

  it('code-review reviewers can read the code but not change it', async () => {
    await initRepo();
    writeFileSync(join(root, 'README.md'), '# demo\nnew line\n');
    const requests: ChatRequest[] = [];
    const runtime = createRuntime({
      provider: mockProvider({
        responses: [
          toolCallResponse('c1', 'read', { path: 'README.md' }),
          toolCallResponse('c2', 'write', { path: 'evil.txt', content: 'x' }),
          textResponse('[]'),
        ],
        onCall: (r) => void requests.push(r),
      }),
      cwd: root,
      storage: createStorage({ backend: 'memory' }),
      audit,
      config: loadConfig({
        cwd: root,
        globalDir: join(root, 'no-global'),
        env: {},
        session: { homeDir: join(root, '.home') },
      }),
    });
    const ctx: CliContext = { cwd: root, config: runtime.config, out: () => undefined, err: () => undefined, runtime };
    try {
      expect(await createCli().execute('code-review', ['--dimensions', 'correctness'], ctx)).toBe(0);
      expect(requests[0]!.tools?.map((t) => t.name).sort()).toEqual(['grep', 'read', 'search']);
      expect(JSON.stringify(requests[1]!.messages)).toContain('new line'); // the read worked
      expect(JSON.stringify(requests[2]!.messages)).toContain('not allowed in review');
      expect(existsSync(join(root, 'evil.txt'))).toBe(false);
    } finally {
      runtime.close();
    }
  });

  it('a blocked merge throws ReviewBlocked from the manager', async () => {
    const repo = await initRepo();
    const wts = new WorktreeManager(repo, audit);
    const wt = await wts.create('w1');
    writeFileSync(join(wt.path, 'big.txt'), 'x\n'.repeat(500));
    await wts.commit(wt, 'big change', prov);
    const gate = new ReviewGate({
      config: { models: [], maxLines: 400, paths: [] },
      provider: mockProvider({ responses: [] }),
      audit,
    });
    await expect(wts.merge('w1', { gate, generator: 'model-a' })).rejects.toBeInstanceOf(ReviewBlocked);
    expect(await wts.get('w1')).toBeDefined();
    await wts.remove('w1');
    expect(await wts.list()).toEqual([]);
  });
});
