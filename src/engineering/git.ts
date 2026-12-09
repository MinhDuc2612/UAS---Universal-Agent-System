/**
 * UAS — Git operations (SE-008) and per-agent worktrees (RT-008).
 *
 * `GitOps` wraps the git CLI: branch, commit (with provenance trailers,
 * SG-020), diff, merge, rollback (revert), and PRs via the `gh` CLI. Every
 * change is audited (`git.<op>`).
 *
 * `WorktreeManager` gives each agent run its own worktree under
 * `<repo>/.uas/worktrees/<id>` on branch `uas/agent/<id>`. On completion the
 * work is committed there, merged back (through the SG-023 review gate when
 * one is given), and the worktree + branch are removed. A blocked or
 * conflicting merge keeps both for a human to look at.
 */
import { execFile } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { isAbsolute, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import type { AuditLog } from '../security/audit-log.js';
import { trailerBlock, type Provenance } from './provenance.js';
import { ReviewBlocked, type ReviewGate, type ReviewOverride } from './review.js';

const run = promisify(execFile);

export class GitError extends Error {}

/** Run git in `cwd`; stdout, or a GitError carrying git's own message. */
export async function git(cwd: string, args: readonly string[]): Promise<string> {
  try {
    return (await run('git', [...args], { cwd, maxBuffer: 64 * 1024 * 1024 })).stdout;
  } catch (err) {
    const e = err as { stderr?: string; message: string };
    throw new GitError(`git ${args[0] ?? ''}: ${(e.stderr || e.message).trim()}`);
  }
}

export class GitOps {
  constructor(
    readonly cwd: string,
    private readonly audit?: AuditLog,
    private readonly actor?: string
  ) {}

  private log(action: string, target: string, context?: Record<string, unknown>): void {
    this.audit?.record({
      ...(this.actor !== undefined ? { actor: this.actor } : {}),
      action: `git.${action}`,
      target,
      outcome: 'ok',
      ...(context ? { context } : {}),
    });
  }

  async isRepo(): Promise<boolean> {
    return git(this.cwd, ['rev-parse', '--is-inside-work-tree']).then(
      (o) => o.trim() === 'true',
      () => false
    );
  }

  async root(): Promise<string> {
    return (await git(this.cwd, ['rev-parse', '--show-toplevel'])).trim();
  }

  async head(): Promise<string> {
    return (await git(this.cwd, ['rev-parse', 'HEAD'])).trim();
  }

  async currentBranch(): Promise<string> {
    return (await git(this.cwd, ['branch', '--show-current'])).trim();
  }

  async branch(name: string, from = 'HEAD'): Promise<void> {
    await git(this.cwd, ['branch', name, from]);
    this.log('branch', name, { from });
  }

  async checkout(ref: string): Promise<void> {
    await git(this.cwd, ['checkout', ref]);
    this.log('checkout', ref);
  }

  /**
   * Stage everything and commit. Provenance is written as git trailers, which
   * rebase, cherry-pick, and merge keep. Undefined when there is nothing to commit.
   */
  async commit(message: string, provenance?: Provenance): Promise<string | undefined> {
    await git(this.cwd, ['add', '-A']);
    if ((await git(this.cwd, ['status', '--porcelain'])).trim() === '') return undefined;
    const args = ['commit', '-q', '-m', message];
    if (provenance) args.push('-m', trailerBlock(provenance));
    await git(this.cwd, args);
    const sha = await this.head();
    this.log('commit', sha, { message: message.split('\n')[0], ...(provenance ? { provenance } : {}) });
    return sha;
  }

  /** `git diff` of the working tree vs `base` (default HEAD), or `base..head`. */
  async diff(base = 'HEAD', head?: string): Promise<string> {
    return git(this.cwd, head !== undefined ? ['diff', `${base}...${head}`] : ['diff', base]);
  }

  /** Merge `branch` into the current branch (no fast-forward). A conflict is aborted and thrown. */
  async merge(branch: string, message?: string): Promise<string> {
    try {
      await git(this.cwd, ['merge', '--no-ff', '--no-edit', ...(message ? ['-m', message] : []), branch]);
    } catch (err) {
      await git(this.cwd, ['merge', '--abort']).catch(() => undefined);
      throw err;
    }
    const sha = await this.head();
    this.log('merge', branch, { into: await this.currentBranch(), commit: sha });
    return sha;
  }

  /** Undo a commit with a new revert commit (history is kept). */
  async rollback(commit: string): Promise<string> {
    await git(this.cwd, ['revert', '--no-edit', commit]);
    const sha = await this.head();
    this.log('rollback', commit, { revert: sha });
    return sha;
  }

  /** Push the current branch and open a PR with the GitHub CLI; returns the PR URL. */
  async pullRequest(title: string, body: string, base?: string): Promise<string> {
    const branch = await this.currentBranch();
    await git(this.cwd, ['push', '-u', 'origin', branch]);
    const args = ['pr', 'create', '--title', title, '--body', body, ...(base ? ['--base', base] : [])];
    const url = (await run('gh', args, { cwd: this.cwd })).stdout.trim();
    this.log('pr', url, { branch, ...(base ? { base } : {}) });
    return url;
  }
}

export interface AgentWorktree {
  readonly id: string;
  readonly path: string;
  readonly branch: string;
}

export interface MergeOptions {
  readonly gate?: ReviewGate;
  /** The model that wrote the change (the reviewer must differ). */
  readonly generator?: string;
  readonly actor?: string;
  readonly override?: ReviewOverride;
}

const BRANCH_PREFIX = 'uas/agent/';
const SAFE_ID = /^[A-Za-z0-9._-]+$/;

export class WorktreeManager {
  constructor(
    private readonly repo: GitOps,
    private readonly audit?: AuditLog
  ) {}

  private async dir(): Promise<string> {
    return join(await this.repo.root(), '.uas', 'worktrees');
  }

  /** Keep `.uas/` out of `git add -A` without touching tracked files. */
  private async exclude(): Promise<void> {
    const common = (await git(this.repo.cwd, ['rev-parse', '--git-common-dir'])).trim();
    const file = join(isAbsolute(common) ? common : resolve(this.repo.cwd, common), 'info', 'exclude');
    const text = existsSync(file) ? readFileSync(file, 'utf8') : '';
    if (!text.split('\n').includes('.uas/')) {
      mkdirSync(join(file, '..'), { recursive: true });
      appendFileSync(file, `${text === '' || text.endsWith('\n') ? '' : '\n'}.uas/\n`);
    }
  }

  async create(id: string): Promise<AgentWorktree> {
    if (!SAFE_ID.test(id)) throw new GitError(`bad worktree id "${id}"`);
    await this.exclude();
    const path = join(await this.dir(), id);
    const branch = `${BRANCH_PREFIX}${id}`;
    await git(this.repo.cwd, ['worktree', 'add', '-q', '-b', branch, path, 'HEAD']);
    this.audit?.record({ action: 'worktree.create', target: path, outcome: 'ok', context: { branch } });
    return { id, path, branch };
  }

  async get(id: string): Promise<AgentWorktree | undefined> {
    return (await this.list()).find((w) => w.id === id);
  }

  /** Agent worktrees that exist now. */
  async list(): Promise<AgentWorktree[]> {
    const raw = await git(this.repo.cwd, ['worktree', 'list', '--porcelain']);
    const out: AgentWorktree[] = [];
    for (const block of raw.split('\n\n')) {
      const path = /^worktree (.+)$/m.exec(block)?.[1];
      const branch = /^branch refs\/heads\/(.+)$/m.exec(block)?.[1];
      if (path && branch?.startsWith(BRANCH_PREFIX)) out.push({ id: branch.slice(BRANCH_PREFIX.length), path, branch });
    }
    return out;
  }

  /** Commit what the agent left in its worktree. */
  async commit(wt: AgentWorktree, message: string, provenance?: Provenance): Promise<string | undefined> {
    return new GitOps(wt.path, this.audit).commit(message, provenance);
  }

  /**
   * Merge the agent branch into the main checkout, then remove the worktree.
   * High-risk changes go through the review gate first (SG-023); a rejection
   * throws ReviewBlocked and keeps everything, unless an admin override is given.
   */
  async merge(id: string, options: MergeOptions = {}): Promise<string> {
    const wt = await this.get(id);
    if (!wt) throw new GitError(`no agent worktree "${id}"`);
    if (options.gate) {
      const diff = await this.repo.diff('HEAD', wt.branch);
      const verdict = await options.gate.check(diff, {
        target: wt.branch,
        ...(options.generator !== undefined ? { generator: options.generator } : {}),
        ...(options.actor !== undefined ? { actor: options.actor } : {}),
        ...(options.override !== undefined ? { override: options.override } : {}),
      });
      if (!verdict.allowed) throw new ReviewBlocked(wt.branch, verdict.review?.rationale ?? 'review required');
    }
    const sha = await this.repo.merge(wt.branch, `Merge agent work ${wt.branch}`);
    await this.remove(id);
    return sha;
  }

  async remove(id: string): Promise<void> {
    const wt = await this.get(id);
    if (!wt) return;
    await git(this.repo.cwd, ['worktree', 'remove', '--force', wt.path]);
    await git(this.repo.cwd, ['branch', '-D', wt.branch]);
    this.audit?.record({ action: 'worktree.remove', target: wt.path, outcome: 'ok', context: { branch: wt.branch } });
  }
}
