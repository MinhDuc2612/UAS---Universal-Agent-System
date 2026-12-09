/**
 * UAS — `uas compat` command (IP-010).
 *
 * Operate on the capability compatibility engine. Subcommands:
 *   uas compat matrix            — the full model × editor matrix
 *   uas compat gaps              — every surfaced gap (missing/degraded)
 *   uas compat check <model> <editor> — one combination
 *   uas compat summary           — counts by status
 */
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import type { CompatStatus } from '../../../interop/compatibility.js';

const STATUS_MARK: Record<CompatStatus, string> = {
  compatible: '✓',
  degraded: '~',
  incompatible: '✗',
};

export const compatCommand: Command = {
  name: 'compat',
  description: 'capability compatibility engine (matrix/gaps/check/summary)',
  usage: 'uas compat <matrix | gaps | check <model> <editor> | summary>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, ...rest] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    try {
      const compat = runtime.compat;
      switch (sub) {
        case 'matrix': {
          const m = compat.matrix();
          const editors = m.editors;
          const models = m.models;
          // Header: model column + one column per editor.
          const nameW = Math.max(12, ...models.map((x) => x.id.length));
          const head = ' '.repeat(nameW) + editors.map((e) => e.id.padStart(10)).join('');
          ctx.out(`Runtime: ${m.runtime.name} v${m.runtime.version}`);
          ctx.out(head);
          for (let i = 0; i < models.length; i++) {
            const row = m.rows[i]!;
            const cells = row.map((c) => STATUS_MARK[c.status].padStart(9) + ' ').join('');
            ctx.out(models[i]!.id.padEnd(nameW) + cells);
          }
          ctx.out(`\n✓ compatible  ~ degraded  ✗ incompatible`);
          return 0;
        }
        case 'gaps': {
          const gaps = compat.gaps();
          if (gaps.length === 0) {
            ctx.out('No gaps: every model × editor combination is compatible.');
            return 0;
          }
          ctx.out(`${gaps.length} gap(s):`);
          for (const g of gaps) {
            const tag = g.required ? 'required' : 'optional';
            ctx.out(`  [${g.dimension}/${tag}] ${g.key}: ${g.detail}`);
          }
          return 0;
        }
        case 'check': {
          const [modelId, editorId] = rest;
          if (modelId === undefined || editorId === undefined) {
            ctx.err('Usage: uas compat check <model> <editor>');
            return 2;
          }
          try {
            const result = compat.check(modelId, editorId);
            ctx.out(`${STATUS_MARK[result.status]} ${result.status}: ${result.model} × ${result.editor}`);
            if (result.gaps.length === 0) {
              ctx.out('  no gaps');
            } else {
              for (const g of result.gaps) {
                const tag = g.required ? 'required' : 'optional';
                ctx.out(`  [${g.dimension}/${tag}] ${g.key}: ${g.detail}`);
              }
            }
            return result.status === 'incompatible' ? 1 : 0;
          } catch (err) {
            ctx.err(err instanceof Error ? err.message : String(err));
            return 1;
          }
        }
        case 'summary': {
          const s = compat.summary();
          ctx.out(`compatible:   ${s.compatible}`);
          ctx.out(`degraded:     ${s.degraded}`);
          ctx.out(`incompatible: ${s.incompatible}`);
          ctx.out(`total:        ${s.total}`);
          return 0;
        }
        default:
          ctx.err('Usage: uas compat <matrix | gaps | check <model> <editor> | summary>');
          return 2;
      }
    } finally {
      if (close) runtime.close();
    }
  },
};
