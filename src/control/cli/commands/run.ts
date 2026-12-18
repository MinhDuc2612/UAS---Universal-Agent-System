/**
 * UAS — `uas run` command (CC-001).
 *
 * Run a task headless: `uas run "task" [--model <id>] [--session <id>]
 * [--max-iterations <n>] [--worktree]`. `--worktree` runs in an isolated git
 * worktree and merges back when done (RT-008). `--dry-run` changes nothing
 * (reads run, other tool calls are described); `--mock <file.json>` gives
 * canned answers for some tools (RT-013). Builds a runtime from config (or uses an injected
 * one), runs the agent loop, and prints the result. Exit code 0 on success,
 * 1 on failure.
 */
import { readFileSync } from 'node:fs';
import { extname, resolve } from 'node:path';
import type { ContentBlock } from '../../../intelligence/providers/interface.js';
import type { AgentResult } from '../../../runtime/agent-loop.js';
import { parseMocks, type Mocks } from '../../../runtime/simulation.js';
import { askOnTerminal, flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

function printResult(ctx: CliContext, result: AgentResult): void {
  ctx.out(`\n${result.finalText}`);
  ctx.out('');
  ctx.out(
    `— ${result.ok ? 'completed' : 'failed'} in ${result.iterations} iteration(s), ${result.usage.inputTokens}→${result.usage.outputTokens} tokens`
  );
  if (result.sessionId !== undefined) ctx.out(`session: ${result.sessionId}`);
  if (result.error !== undefined) ctx.out(`error: ${result.error}`);
  const wt = result.worktree;
  if (wt)
    ctx.out(
      wt.merged
        ? `worktree ${wt.id}: merged (${wt.commit ?? 'no changes'})`
        : `worktree ${wt.id}: kept on ${wt.branch}${wt.blocked ? ` (${wt.blocked})` : ''}`
    );
}

const PROFILES = ['dev', 'research', 'review'];

const IMAGE_TYPES: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
/** The smallest per-image limit of the cloud providers (Anthropic: 5 MB). */
const MAX_IMAGE_BYTES = 5 * 1024 * 1024;

/** IN-013: an image file as an image block, or the reason it cannot be one. */
function readImage(cwd: string, path: string): ContentBlock | string {
  const mimeType = IMAGE_TYPES[extname(path).toLowerCase()];
  if (mimeType === undefined) return `--image ${path}: must be a png, jpg, gif or webp file`;
  let bytes: Buffer;
  try {
    bytes = readFileSync(resolve(cwd, path));
  } catch {
    return `--image ${path}: cannot read the file`;
  }
  if (bytes.length > MAX_IMAGE_BYTES) return `--image ${path}: larger than 5 MB`;
  return { type: 'image', url: `data:${mimeType};base64,${bytes.toString('base64')}`, mimeType };
}

export const runCommand: Command = {
  name: 'run',
  description: 'run a task headless',
  usage:
    'uas run "<task>" [--model <id>] [--session <id>] [--max-iterations <n>] [--agent <id>] [--profile dev|research|review] [--skill a,b] [--rule a,b] [--image a.png,b.jpg] [--worktree] [--dry-run] [--mock <file.json>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const task = args.positionals.join(' ').trim();
    if (task === '') {
      ctx.err('Usage: uas run "<task>"');
      return 2;
    }
    const profile = flagString(args, 'profile');
    if (profile !== undefined && !PROFILES.includes(profile)) {
      ctx.err(`--profile must be one of: ${PROFILES.join(', ')}`);
      return 2;
    }
    const list = (name: string): string[] | undefined =>
      flagString(args, name)
        ?.split(',')
        .map((s) => s.trim())
        .filter((s) => s !== '');
    const mockFile = flagString(args, 'mock');
    let mocks: Mocks | undefined;
    if (mockFile !== undefined) {
      try {
        mocks = parseMocks(JSON.parse(readFileSync(resolve(ctx.cwd, mockFile), 'utf8')));
      } catch (err) {
        ctx.err(`--mock ${mockFile}: ${err instanceof Error ? err.message : String(err)}`);
        return 2;
      }
    }
    const dry = flagBool(args, 'dry-run');
    const skills = list('skill');
    const rules = list('rule');
    const images = (list('image') ?? []).map((p) => readImage(ctx.cwd, p));
    const bad = images.filter((i) => typeof i === 'string');
    if (bad.length > 0) {
      for (const reason of bad) ctx.err(reason);
      return 2;
    }
    const { runtime, close } = runtimeFor(ctx, askOnTerminal);
    try {
      const result = await runtime.runTask({
        task,
        ...(images.length > 0 ? { images: images as ContentBlock[] } : {}),
        ...(flagString(args, 'agent') !== undefined ? { agent: flagString(args, 'agent') } : {}),
        ...(profile !== undefined ? { profile: profile as 'dev' | 'research' | 'review' } : {}),
        ...(skills !== undefined ? { skills } : {}),
        ...(rules !== undefined ? { rules } : {}),
        ...(flagString(args, 'model') !== undefined ? { model: flagString(args, 'model') } : {}),
        ...(flagString(args, 'session') !== undefined ? { sessionId: flagString(args, 'session') } : {}),
        ...(flagBool(args, 'worktree') ? { worktree: true } : {}),
        ...(dry ? { dryRun: true } : {}),
        ...(mocks !== undefined ? { mocks } : {}),
        ...(flagString(args, 'max-iterations') !== undefined
          ? { maxIterations: Number(flagString(args, 'max-iterations')) }
          : {}),
      });
      printResult(ctx, result);
      if (dry) ctx.out('dry run: nothing was changed (reads ran; other tool calls were only described).');
      return result.ok ? 0 : 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
