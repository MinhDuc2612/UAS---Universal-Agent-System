/**
 * UAS — `uas models` command (IN-010 / LMH-*).
 *
 * Report the Local Model Hub: the OpenAI-compatible endpoint, installed models
 * (with a fit estimate against this machine), and the models the engine has
 * available (with loaded state). Local-first: the store + hardware are offline;
 * the engine list is best-effort (a down Ollama is reported, not fatal).
 * `bench` compares models on speed, quality and cost (LMH-007); `lora`
 * attaches and detaches LoRA adapters on a vLLM server (LMH-008).
 */
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import {
  benchmark,
  DEFAULT_BENCH_CASES,
  formatBytes,
  parseBenchCases,
  VllmLora,
} from '../../../intelligence/model-hub/index.js';
import { providerEndpoint } from '../../../runtime/factory.js';

const message = (err: unknown): string => (err instanceof Error ? err.message : String(err));

async function bench(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const models = (args.positionals[1] ?? '')
    .split(',')
    .map((m) => m.trim())
    .filter((m) => m !== '');
  if (models.length === 0) {
    ctx.err('usage: uas models bench <model,model,...> [--cases file.json]');
    return 2;
  }
  const file = flagString(args, 'cases');
  let cases = DEFAULT_BENCH_CASES;
  if (file !== undefined) {
    try {
      cases = parseBenchCases(JSON.parse(readFileSync(resolve(ctx.cwd, file), 'utf8')));
    } catch (err) {
      ctx.err(`--cases ${file}: ${message(err)}`);
      return 2;
    }
  }
  const { runtime, close } = runtimeFor(ctx);
  try {
    if (ctx.config.cache.team) {
      ctx.out('note: the team cache is on. A cached answer is fast and free; turn cache.team off for true numbers.');
    }
    const rows = await benchmark(runtime.engine, models, cases, { cost: () => runtime.usage().used.costUsd });
    const w = Math.max(5, ...models.map((m) => m.length));
    ctx.out(`${cases.length} cases per model, best first:`);
    ctx.out(`${'model'.padEnd(w)}  pass  avg ms  tok/s   cost $  errors`);
    for (const r of rows) {
      const ms = r.errors === r.calls ? '-' : r.avgMs.toFixed(0);
      const errors = r.errors > 0 ? `${r.errors} (${r.firstError})` : '0';
      ctx.out(
        `${r.model.padEnd(w)}  ${`${r.passed}/${r.scored}`.padEnd(4)}  ${ms.padStart(6)}  ${r.tokensPerSec.toFixed(1).padStart(5)}  ${r.costUsd.toFixed(4).padStart(7)}  ${errors}`
      );
    }
    return rows.some((r) => r.errors < r.calls) ? 0 : 1;
  } finally {
    if (close) runtime.close();
  }
}

async function lora(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const [, provider, action, name, path] = args.positionals;
  const usage = 'usage: uas models lora <provider> [attach <name> <path> | detach <name>]';
  if (provider === undefined) {
    ctx.err(usage);
    return 2;
  }
  const baseUrl = providerEndpoint(ctx.config, provider);
  if (baseUrl === undefined) {
    ctx.err(`no provider "${provider}" with a baseUrl in config`);
    return 2;
  }
  const vllm = new VllmLora({ baseUrl });
  try {
    if (action === undefined) {
      const adapters = await vllm.list();
      if (adapters.length === 0) ctx.out('(no LoRA adapters loaded)');
      for (const a of adapters) ctx.out(`${a.model}  + ${a.name}  (${a.path})`);
      return 0;
    }
    if (action === 'attach' && name !== undefined && path !== undefined) {
      await vllm.attach(name, path);
      ctx.out(`attached ${name}. Call the model "${name}" to use it.`);
      return 0;
    }
    if (action === 'detach' && name !== undefined) {
      await vllm.detach(name);
      ctx.out(`detached ${name}`);
      return 0;
    }
  } catch (err) {
    ctx.err(message(err));
    return 1;
  }
  ctx.err(usage);
  return 2;
}

export const modelsCommand: Command = {
  name: 'models',
  description: 'local model hub (installed, engine, fit)',
  usage:
    'uas models | uas models bench <model,model,...> [--cases file.json] | uas models lora <provider> [attach <name> <path> | detach <name>]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    if (args.positionals[0] === 'bench') return bench(args, ctx);
    if (args.positionals[0] === 'lora') return lora(args, ctx);
    const { runtime, close } = runtimeFor(ctx);
    try {
      const hub = runtime.modelHub;
      const endpoint = hub.endpoint();
      ctx.out(`endpoint:   ${endpoint ?? '(no engine endpoint)'}`);
      ctx.out(`low-end:    ${runtime.lowEnd.lowEnd ? 'on' : 'off'} — ${runtime.lowEnd.reason}`);

      // Installed models (the hub's own store) with a fit estimate.
      const installed = hub.listInstalled();
      ctx.out(`\nInstalled (${installed.length}):`);
      if (installed.length === 0) ctx.out('  (none)');
      for (const m of installed) {
        const fit = hub.estimateFit({
          id: m.id,
          name: m.name,
          source: m.source,
          ...(m.sizeBytes !== undefined ? { sizeBytes: m.sizeBytes } : {}),
        });
        const size = m.sizeBytes !== undefined ? formatBytes(m.sizeBytes) : '?';
        ctx.out(
          `  ${m.id}@${m.version}  ${size}  ${fit.fits ? 'fits' : `no fit (${fit.reasons.join('; ') || 'unknown'})`}`
        );
      }

      // Engine models (live, best-effort).
      let engineModels: readonly { id: string; loaded: boolean }[] = [];
      try {
        engineModels = await hub.engineModels();
      } catch {
        ctx.out('\nEngine models: (engine unreachable)');
        return 0;
      }
      ctx.out(`\nEngine models (${engineModels.length}):`);
      if (engineModels.length === 0) ctx.out('  (none)');
      for (const m of engineModels) {
        ctx.out(`  ${m.id}${m.loaded ? '  [loaded]' : ''}`);
      }

      return 0;
    } finally {
      if (close) runtime.close();
    }
  },
};
