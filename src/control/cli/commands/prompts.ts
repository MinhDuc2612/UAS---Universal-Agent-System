/**
 * UAS — `uas prompts` command (IN-012).
 *
 * Operate on the prompt registry. Subcommands:
 *   uas prompts list
 *   uas prompts show <name> [--version <v>]
 *   uas prompts versions <name>
 *   uas prompts render <name> --var key=value [--var ...] [--version <v>]
 *   uas prompts scan <text>
 */
import { runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { InjectionBlockedError } from '../../../intelligence/prompts/index.js';

/** Collect repeated `--var key=value` flags into a record. */
function collectVars(args: ParsedArgs): Record<string, string> {
  const vars: Record<string, string> = {};
  for (const [key, value] of args.flags.entries()) {
    if (key.startsWith('var:') && typeof value === 'string') {
      vars[key.slice('var:'.length)] = value;
    }
  }
  return vars;
}

export const promptsCommand: Command = {
  name: 'prompts',
  description: 'prompt registry (list/show/versions/render/scan)',
  usage: 'uas prompts <list | show <name> | versions <name> | render <name> --var k=v | scan <text>>',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, ...rest] = args.positionals;
    const { runtime, close } = runtimeFor(ctx);
    try {
      switch (sub) {
        case 'list': {
          const names = runtime.prompts.names();
          if (names.length === 0) ctx.out('No prompts registered.');
          for (const name of names) {
            const versions = runtime.prompts.versions(name);
            const latest = runtime.prompts.latestVersion(name);
            ctx.out(`${name}  versions: ${versions.join(', ')}  (latest: ${latest ?? '—'})`);
          }
          return 0;
        }
        case 'show': {
          const name = rest[0];
          if (name === undefined) {
            ctx.err('Usage: uas prompts show <name> [--version <v>]');
            return 2;
          }
          const version =
            typeof args.flags.get('version') === 'string' ? (args.flags.get('version') as string) : undefined;
          const template = runtime.prompts.get(name, version);
          if (template === undefined) {
            ctx.err(`Prompt '${name}'${version !== undefined ? `@${version}` : ''} not found.`);
            return 1;
          }
          ctx.out(`${template.id}  vars: [${template.variables.join(', ')}]`);
          if (template.description !== undefined) ctx.out(`  ${template.description}`);
          ctx.out(template.template);
          return 0;
        }
        case 'versions': {
          const name = rest[0];
          if (name === undefined) {
            ctx.err('Usage: uas prompts versions <name>');
            return 2;
          }
          const versions = runtime.prompts.versions(name);
          if (versions.length === 0) ctx.out(`No versions for '${name}'.`);
          for (const v of versions) ctx.out(v);
          return 0;
        }
        case 'render': {
          const name = rest[0];
          if (name === undefined) {
            ctx.err('Usage: uas prompts render <name> --var key=value [--var ...]');
            return 2;
          }
          const version =
            typeof args.flags.get('version') === 'string' ? (args.flags.get('version') as string) : undefined;
          const vars = collectVars(args);
          try {
            const rendered = runtime.prompts.render(name, vars, version);
            ctx.out(rendered.text);
            return 0;
          } catch (err) {
            if (err instanceof InjectionBlockedError) {
              ctx.err(`Blocked: prompt injection detected in a variable value (${err.message}).`);
              return 1;
            }
            throw err;
          }
        }
        case 'scan': {
          const text = rest.join(' ');
          if (text === '') {
            ctx.err('Usage: uas prompts scan <text>');
            return 2;
          }
          const report = runtime.prompts.scan(text);
          if (report.findings.length === 0) {
            ctx.out('No injection patterns detected.');
            return 0;
          }
          ctx.out(`blocked: ${report.blocked}`);
          for (const f of report.findings) {
            ctx.out(`  [${f.severity}] ${f.category}: ${f.match}`);
          }
          return report.blocked ? 1 : 0;
        }
        default:
          ctx.err('Usage: uas prompts <list | show <name> | versions <name> | render <name> --var k=v | scan <text>>');
          return 2;
      }
    } finally {
      if (close) runtime.close();
    }
  },
};
