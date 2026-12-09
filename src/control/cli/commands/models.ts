/**
 * UAS — `uas models` command (IN-010 / LMH-*).
 *
 * Report the Local Model Hub: the OpenAI-compatible endpoint, installed models
 * (with a fit estimate against this machine), and the models the engine has
 * available (with loaded state). Local-first: the store + hardware are offline;
 * the engine list is best-effort (a down Ollama is reported, not fatal).
 */
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { formatBytes } from '../../../intelligence/model-hub/index.js';

export const modelsCommand: Command = {
  name: 'models',
  description: 'local model hub (installed, engine, fit)',
  usage: 'uas models',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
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
