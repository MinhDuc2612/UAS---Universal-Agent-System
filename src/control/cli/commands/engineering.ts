/**
 * UAS — engineering commands (git, worktrees, artifacts, provenance, review).
 *
 *   uas worktree list                         agent worktrees (RT-008)
 *   uas worktree merge <id> [--override <reason>]   merge one back (review gate applies)
 *   uas worktree remove <id>
 *   uas provenance [--file f] [--commit c] [--model m] [--agent a] [--session s]   (SG-020)
 *   uas artifacts [<name> [--version n | --versions]]   list / print versioned artifacts (SE-008)
 *   uas review [<base>]                       second-model review of the diff vs base (SG-023)
 *   uas rollback <commit>                     revert a commit (SE-008)
 *
 * The local CLI user owns the machine, so `--override` counts as an admin
 * override; it needs a reason and is audited.
 */
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const actorName = (): string => process.env.USER ?? process.env.USERNAME ?? 'cli';

export const worktreeCommand: Command = {
  name: 'worktree',
  description: 'list / merge / remove agent worktrees',
  usage: 'uas worktree list | merge <id> [--override <reason>] | remove <id>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const [sub = 'list', id] = args.positionals;
      if (sub === 'list') {
        for (const w of await runtime.worktrees.list()) ctx.out(`${w.id}  ${w.branch}  ${w.path}`);
        return 0;
      }
      if (id === undefined) {
        ctx.err(`usage: ${this.usage}`);
        return 2;
      }
      if (sub === 'remove') {
        await runtime.worktrees.remove(id);
        ctx.out(`Removed ${id}.`);
        return 0;
      }
      const reason = flagString(args, 'override');
      const sha = await runtime.worktrees.merge(id, {
        gate: runtime.reviewGate,
        actor: actorName(),
        ...(reason !== undefined ? { override: { actor: actorName(), role: 'admin', reason } } : {}),
      });
      ctx.out(`Merged ${id} (${sha.slice(0, 12)}).`);
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const provenanceCommand: Command = {
  name: 'provenance',
  description: 'which model / agent / session wrote a file or commit',
  usage: 'uas provenance [--file <path>] [--commit <sha>] [--model <id>] [--agent <id>] [--session <id>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { queryProvenance } = await import('../../../engineering/provenance.js');
    const filter = Object.fromEntries(
      ['file', 'commit', 'model', 'agent', 'session']
        .map((k) => [k, flagString(args, k)] as const)
        .filter(([, v]) => v !== undefined)
    );
    const { files, commits } = await queryProvenance(ctx.cwd, filter);
    for (const c of commits) ctx.out(`${c.commit.slice(0, 12)}  ${c.model}  ${c.agent}  ${c.session}  ${c.subject}`);
    for (const f of files) ctx.out(`${f.ts}  ${f.file}  ${f.model}  ${f.agent}  ${f.session}`);
    if (files.length + commits.length === 0) ctx.out('No AI provenance found.');
    return 0;
  },
};

export const artifactsCommand: Command = {
  name: 'artifacts',
  description: 'list or print versioned artifacts',
  usage: 'uas artifacts [<name> [--version <n> | --versions]]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { ArtifactStore } = await import('../../../engineering/artifacts.js');
    const store = new ArtifactStore(ctx.cwd);
    const [name] = args.positionals;
    if (name === undefined) {
      for (const m of store.list()) ctx.out(`${m.name}  v${m.version}  ${m.kind}  ${m.bytes} B  ${m.createdAt}`);
      return 0;
    }
    const v = flagString(args, 'version');
    if (flagBool(args, 'versions')) {
      for (const m of store.list(name)) ctx.out(`v${m.version}  ${m.sha256.slice(0, 12)}  ${m.createdAt}`);
      return 0;
    }
    const got = store.read(name, v !== undefined ? Number(v) : undefined);
    if (!got) {
      ctx.err(`No artifact "${name}"${v !== undefined ? ` v${v}` : ''}.`);
      return 1;
    }
    ctx.out(got.data.toString('utf8'));
    return 0;
  },
};

export const reviewCommand: Command = {
  name: 'review',
  description: 'second-model review of the current diff when it is high-risk',
  usage: 'uas review [<base>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const diff = await runtime.git.diff(args.positionals[0] ?? 'HEAD');
      const verdict = await runtime.reviewGate.check(diff, { target: 'working tree', actor: actorName() });
      if (!verdict.risk.highRisk) {
        ctx.out(
          `Not high-risk (${verdict.risk.changedLines} lines, ${verdict.risk.files.length} files): no review needed.`
        );
        return 0;
      }
      for (const r of verdict.risk.reasons) ctx.out(`high-risk: ${r}`);
      const review = verdict.review!;
      ctx.out(`${review.decision.toUpperCase()} by ${review.reviewer ?? '(no reviewer)'}: ${review.rationale}`);
      return verdict.allowed ? 0 : 1;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const rollbackCommand: Command = {
  name: 'rollback',
  description: 'revert a commit with a new commit',
  usage: 'uas rollback <commit>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [commit] = args.positionals;
    if (commit === undefined) {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx);
    try {
      ctx.out(`Reverted ${commit}: ${(await runtime.git.rollback(commit)).slice(0, 12)}`);
      return 0;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
