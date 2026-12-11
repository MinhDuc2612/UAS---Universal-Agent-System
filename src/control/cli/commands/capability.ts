/**
 * UAS — `uas capability` command (EC-008, EC-012, EC-013).
 *
 * Install and update sources of agents, skills, commands, … :
 *   uas capability install <name> <folder> [--force]
 *   uas capability update <name> [folder] [--force]
 *   uas capability rollback <name>
 *   uas capability approve <name|folder>      trust exactly these files
 *   uas capability remove <name>
 *   uas capability list
 *   uas capability check                      test everything, show what is missing
 *
 * For publishers:
 *   uas capability keygen --out <dir>
 *   uas capability sign <folder> --version <v> --key <private.pem> [--min-uas <version>]
 */
import { mkdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';
import { checkContent, type InstallResult } from '../../../ecosystem/lifecycle.js';
import { signSource } from '../../../ecosystem/signing.js';
import { generateSigningKeys } from '../../../security/signature.js';
import { flagBool, flagString, runtimeFor } from '../index.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

const USAGE =
  'uas capability <install <name> <folder> | update <name> [folder] | rollback <name> | approve <name|folder> | ' +
  'remove <name> | list | check | keygen --out <dir> | sign <folder> --version <v> --key <private.pem>> [--force]';

/** Print at most 10 lines of a list. */
function some(ctx: CliContext, title: string, lines: readonly string[]): void {
  if (lines.length === 0) return;
  ctx.out(`${title} (${lines.length}):`);
  for (const line of lines.slice(0, 10)) ctx.out(`  ${line}`);
  if (lines.length > 10) ctx.out(`  … and ${lines.length - 10} more`);
}

function report(ctx: CliContext, r: InstallResult): number {
  const version = `${r.id} ${r.version}`;
  const { check } = r;
  if (check !== undefined) {
    ctx.out(`New: ${check.added.length}. Changed: ${check.changed.length}. Removed: ${check.removed.length}.`);
    some(ctx, 'Problems', check.problems);
    some(ctx, 'Good to know', check.warnings);
  }
  switch (r.state) {
    case 'installed':
      ctx.out(
        `Installed ${version}${r.from !== undefined ? ` (before: ${r.from})` : ''}${r.signed ? ', signed' : ''}.`
      );
      return 0;
    case 'unchanged':
      ctx.out(`${version} is already installed.`);
      return 0;
    case 'quarantined':
      ctx.err(`${version} is in quarantine: ${r.reason ?? 'it is not trusted'}. UAS does not use it.`);
      ctx.err(`If you trust these files, run: uas capability approve ${r.id}`);
      return 1;
    case 'refused':
      ctx.err(
        `Not installed: ${version} has problems.${r.from !== undefined ? ` UAS still uses ${r.from}.` : ''} ` +
          'To install it anyway, install it again with --force.'
      );
      return 1;
  }
}

export const capabilityCommand: Command = {
  name: 'capability',
  description: 'install, update, check and sign sources of agents and skills',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [action = 'list', name, folder] = args.positionals;
    const force = flagBool(args, 'force');
    const { runtime, close } = runtimeFor(ctx);
    const store = runtime.capabilities;
    try {
      switch (action) {
        case 'install':
          if (name === undefined || folder === undefined) break;
          return report(ctx, await store.install(name, folder, { force }));
        case 'update':
          if (name === undefined) break;
          if (!store.list().has(name)) throw new Error(`"${name}" is not installed`);
          return report(ctx, await store.install(name, folder, { force }));
        case 'approve': {
          if (name === undefined) break;
          const result = await store.approve(name, { force });
          if (result !== undefined) return report(ctx, result);
          ctx.out(`Approved ${name}. If one file changes, it must be approved again.`);
          return 0;
        }
        case 'rollback': {
          if (name === undefined) break;
          const { from, to } = store.rollback(name);
          ctx.out(`${name}: now ${to}${from !== undefined ? ` (was ${from})` : ''}.`);
          return 0;
        }
        case 'remove':
          if (name === undefined) break;
          if (!store.remove(name)) throw new Error(`"${name}" is not installed`);
          ctx.out(`Removed ${name}.`);
          return 0;
        case 'list': {
          const sources = [...store.list()];
          if (sources.length === 0) ctx.out('Nothing installed. Start: uas capability install <name> <folder>');
          for (const [id, s] of sources) {
            const now = s.current;
            ctx.out(`${id}  ${now !== undefined ? `${now.version}${now.signed ? ' (signed)' : ''}` : 'not in use'}`);
            const blocked = store.blocked(id);
            if (blocked !== undefined) ctx.out(`  NOT IN USE: ${blocked}. To trust it: uas capability approve ${id}`);
            if (s.previous !== undefined) ctx.out(`  before: ${s.previous.version}`);
            if (s.quarantined !== undefined) {
              ctx.out(`  in quarantine: ${s.quarantined.version} — ${s.quarantined.reason ?? 'not trusted'}`);
            }
          }
          return 0;
        }
        case 'check': {
          const content = await runtime.inherited();
          if (content === undefined) {
            ctx.out('Nothing to check.');
            return 0;
          }
          const { tested, failed, missing } = checkContent(content);
          some(ctx, 'Cannot be used', failed);
          some(ctx, 'Missing', missing);
          ctx.out(`Tested ${tested}. Cannot be used: ${failed.length}. Missing: ${missing.length}.`);
          return failed.length + missing.length > 0 ? 1 : 0;
        }
        case 'keygen': {
          const out = flagString(args, 'out');
          if (out === undefined) break;
          const keys = generateSigningKeys();
          mkdirSync(out, { recursive: true });
          const secret = join(out, 'capability.key');
          writeFileSync(secret, keys.privateKey, { mode: 0o600, flag: 'wx' }); // never overwrite a key
          writeFileSync(join(out, 'capability.pub'), keys.publicKey);
          ctx.out(`Wrote ${secret} (keep it secret) and ${join(out, 'capability.pub')}.`);
          ctx.out(
            'Users add the public key to ~/.uas/config.json: "capabilities": { "trustedKeys": ["<public key>"] }'
          );
          return 0;
        }
        case 'sign': {
          const version = flagString(args, 'version');
          const key = flagString(args, 'key');
          const minUasVersion = flagString(args, 'min-uas');
          if (name === undefined || version === undefined || key === undefined) break;
          if (!relative(realpathSync(name), realpathSync(key)).startsWith('..')) {
            throw new Error('The secret key is in the folder. Move it out first: the folder is for other people.');
          }
          const signed = signSource(name, {
            version,
            privateKey: readFileSync(key, 'utf8'),
            ...(minUasVersion !== undefined ? { minUasVersion } : {}),
          });
          ctx.out(`Signed ${Object.keys(signed.files).length} files as version ${version}.`);
          return 0;
        }
      }
      ctx.err(`Usage: ${USAGE}`);
      return 2;
    } catch (err) {
      ctx.err(err instanceof Error ? err.message : String(err));
      return 1;
    } finally {
      if (close) runtime.close();
    }
  },
};
