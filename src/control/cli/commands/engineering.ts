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
 *   uas code-review [<base>]                  reviewers → dedup → adversarial verify (SE-010, RT-010)
 *   uas tdd "<feature>" --test "<cmd>"        failing test → implement → verify (SE-009)
 *   uas replay <runId> [--run]                rebuild a run from its trace, no side effects (RT-014)
 *
 * On a personal machine the CLI user owns it, so `--override` counts as an
 * admin override (it needs a reason and is audited). On a machine that follows
 * an org policy (`orgPolicy.publicKey` set) the CLI user is not an org admin:
 * the override is refused, and an org admin merges through the server instead.
 */
import { join } from 'node:path';
import { ReviewBlocked } from '../../../engineering/review.js';
import { readTrace } from '../../../infrastructure/observability/tracer.js';
import { DEFAULT_MODEL } from '../../../intelligence/providers/router.js';
import type { UasRuntime } from '../../../runtime/factory.js';
import { reviewPipeline } from '../../../runtime/orchestration/code-review.js';
import { agentLoopRunner } from '../../../runtime/orchestration/orchestrator.js';
import { reconstruct, replay } from '../../../runtime/orchestration/replay.js';
import { tddLoop } from '../../../runtime/orchestration/tdd.js';
import type { SubAgentRunner } from '../../../runtime/orchestration/types.js';
import type { Executor } from '../../../runtime/tool-executor.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { CliContext, Command, ParsedArgs } from '../index.js';

const actorName = (): string => process.env.USER ?? process.env.USERNAME ?? 'cli';

/** Tools a reviewer may use: look at the code, never change it. */
const REVIEW_TOOLS = new Set(['read', 'search', 'grep']);

/**
 * Reviewers and verifiers read the code around the diff (through the normal
 * policy + sandbox path) but cannot write, edit, or run commands.
 */
function readOnlyRunner(runtime: UasRuntime, model: string): SubAgentRunner {
  const executor: Executor = {
    definitions: () => runtime.executor.definitions().filter((d) => REVIEW_TOOLS.has(d.name)),
    execute: async (name, input, signal) =>
      REVIEW_TOOLS.has(name)
        ? runtime.executor.execute(name, input, signal)
        : { ok: false, output: '', error: `${name} is not allowed in review (read-only)` },
  };
  return agentLoopRunner({ provider: runtime.engine, executor, model, maxIterations: 8 });
}

export const codeReviewCommand: Command = {
  name: 'code-review',
  description: 'parallel reviewers → dedup → adversarial verification of the diff',
  usage: 'uas code-review [<base>] [--model <id>] [--verifier-model <id>] [--dimensions a,b]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const { runtime, close } = runtimeFor(ctx);
    try {
      const diff = await runtime.git.diff(args.positionals[0] ?? 'HEAD');
      if (diff.trim() === '') {
        ctx.out('No changes to review.');
        return 0;
      }
      const model = flagString(args, 'model') ?? DEFAULT_MODEL;
      const vModel = flagString(args, 'verifier-model') ?? model;
      const dims = flagString(args, 'dimensions')
        ?.split(',')
        .map((d) => d.trim());
      const r = await reviewPipeline({
        diff,
        reviewer: readOnlyRunner(runtime, model),
        verifiers: [readOnlyRunner(runtime, vModel), readOnlyRunner(runtime, vModel)],
        ...(dims ? { dimensions: dims } : {}),
      });
      for (const f of r.findings) {
        const where = `${f.file ?? ''}${f.line ? `:${f.line}` : ''}`;
        ctx.out(`${f.severity.toUpperCase().padEnd(8)} ${f.status.padEnd(10)} ${where}  ${f.title}`);
      }
      ctx.out(`${r.findings.length} findings kept, ${r.refuted.length} refuted, ${r.raw} raw.`);
      if (r.failedReviewers.length > 0) ctx.err(`Reviewers failed: ${r.failedReviewers.join(', ')}`);
      return r.findings.some((f) => f.status === 'confirmed') ? 1 : 0;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const tddCommand: Command = {
  name: 'tdd',
  description: 'test-driven loop: failing test → implement → verify',
  usage: 'uas tdd "<feature>" --test "<command>" [--rounds <n>] [--model <id>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const feature = args.positionals.join(' ');
    const test = flagString(args, 'test');
    if (feature === '' || test === undefined) {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx);
    try {
      const model = flagString(args, 'model');
      const runner: SubAgentRunner = {
        async run(task) {
          const r = await runtime.runTask({ task, ...(model !== undefined ? { model } : {}) });
          return { ok: r.ok, output: r.finalText, ...(r.error !== undefined ? { error: r.error } : {}) };
        },
      };
      const rounds = flagString(args, 'rounds');
      const result = await tddLoop({
        feature,
        runner,
        // Through the normal tool path: policy + sandbox apply to the test command.
        runTests: async () => {
          const r = await runtime.executor.execute('bash', { command: test });
          return { ok: r.ok, output: r.output || (r.error ?? '') };
        },
        ...(rounds !== undefined ? { maxFixRounds: Number(rounds) } : {}),
        onPhase: (p) => ctx.out(`${p.phase} #${p.attempt}: tests ${p.testsPassed ? 'pass' : 'fail'}`),
      });
      ctx.out(result.ok ? 'TDD done: tests pass.' : `TDD stopped: ${result.error}`);
      return result.ok ? 0 : 1;
    } finally {
      if (close) runtime.close();
    }
  },
};

export const replayCommand: Command = {
  name: 'replay',
  description: 'rebuild a past run from its trace; re-run it with no side effects',
  usage: 'uas replay <runId|trace.jsonl> [--run]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [id] = args.positionals;
    if (id === undefined) {
      ctx.err(`usage: ${this.usage}`);
      return 2;
    }
    const path = id.endsWith('.jsonl') ? id : join(ctx.cwd, '.uas', 'traces', `${id}.jsonl`);
    const rec = reconstruct(readTrace(path));
    if (rec.steps.length === 0) {
      ctx.err(`No trace steps in ${path}.`);
      return 1;
    }
    ctx.out(`run ${rec.runId}  ${rec.startedAt ?? ''} → ${rec.endedAt ?? '?'}  ok=${String(rec.ok)}`);
    if (rec.task) ctx.out(`task: ${rec.task}`);
    for (const s of rec.steps) {
      if (s.text) ctx.out(`#${s.iteration} model: ${s.text.slice(0, 300)}`);
      for (const c of s.toolCalls) {
        const res = c.ok ? 'ok' : `error ${c.error ?? ''}`;
        ctx.out(`#${s.iteration}   ${c.tool}(${JSON.stringify(c.input).slice(0, 120)}) → ${res}`);
      }
    }
    if (flagBool(args, 'run')) {
      const r = await replay(rec);
      ctx.out(`replayed: ${r.iterations} iterations, ${r.divergences.length} divergences`);
      for (const d of r.divergences) ctx.out(`  diverged: ${d}`);
      return r.divergences.length === 0 ? 0 : 1;
    }
    return 0;
  },
};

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
      const managed = ctx.config.orgPolicy.publicKey !== undefined;
      const sha = await runtime.worktrees
        .merge(id, {
          gate: runtime.reviewGate,
          actor: actorName(),
          ...(reason !== undefined
            ? { override: { actor: actorName(), role: managed ? 'developer' : 'admin', reason } }
            : {}),
        })
        .catch((err: unknown) => {
          if (reason !== undefined && managed && err instanceof ReviewBlocked) {
            ctx.err(
              'This machine follows an org policy, so a local --override is not an admin override. ' +
                `Ask an org admin to merge it: POST /api/v1/admin/worktrees/${id}/merge with {"override":"<reason>"}.`
            );
          }
          throw err;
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
