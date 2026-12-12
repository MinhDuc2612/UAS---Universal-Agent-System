/**
 * UAS — `uas ecc` command (SE-001 – SE-007).
 *
 * Use the ECC content imported from `ecc.root` (config):
 *   uas ecc list [kind]                         counts, or names of one kind
 *   uas ecc command <name> [args…] [--model]    run a command as a task (SE-002)
 *   uas ecc workflow <name> [--args <json>]     run a workflow (SE-006)
 *   uas ecc check [--ecc <folder>]              ECC data files against ECC's schemas (EC-004)
 *   uas ecc profile show|preview|explain …      ECC context profiles, read-only (ECC `profile`)
 *   uas ecc trust <did> [--allow a,b] [--fail-open] [--url <https>]   AURA trust check (opt-in, read-only)
 *
 * Agents, skills, rules and contexts are used through `uas run --agent
 * ecc:<name> --skill … --rule … --profile …`.
 */
import { askOnTerminal, flagBool, flagString, runtimeFor } from '../index.js';
import { AURA_DEFAULT_ALLOW, auraVerdict, trustGate } from '../../../ecosystem/aura.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';
import { ECC_KINDS, eccManifest, type EccKind } from '../../../ecosystem/adapters/ecc.js';
import { checkEccData, contextProfile, eccRoot, planProfile, skillRegistry } from '../../../ecosystem/ecc-data.js';
import { UAS_VERSION, resolveHomeDir } from '../../../runtime/factory.js';

const PROFILE_USAGE =
  'uas ecc profile <show [lean|full] | preview [lean|full] [--include skill:a,skill:b] [--exclude skill:c] | explain <skill> [--profile lean|full]>';
const USAGE =
  'uas ecc <list [kind] | command <name> [args…] | workflow <name> [--args <json>] | check | profile … | trust <did>> [--model <id>] [--ecc <folder>]\n' +
  PROFILE_USAGE;
const NO_ECC = 'No ECC folder. Set "ecc.root", run uas capability install ecc <folder>, or give --ecc <folder>.';

const rootFor = (args: ParsedArgs, ctx: CliContext): string | undefined =>
  flagString(args, 'ecc') ?? eccRoot(ctx.config, resolveHomeDir(ctx.config), UAS_VERSION, ctx.cwd);

/**
 * `uas ecc trust <did>`: ECC's AURA gate. Exit 0 = the verdict is allowed (default
 * trusted, caution), 1 = not, 2 = bad input. Only this command calls AURA.
 */
async function trust(args: ParsedArgs, ctx: CliContext): Promise<number> {
  const did = args.positionals[1];
  if (did === undefined) {
    ctx.err('Usage: uas ecc trust <did> [--allow trusted,caution] [--fail-open] [--url <https address>]');
    return 2;
  }
  const allow = flagString(args, 'allow')?.split(',') ?? AURA_DEFAULT_ALLOW;
  const url = flagString(args, 'url');
  try {
    const v = await auraVerdict(did, url !== undefined ? { baseUrl: url } : {});
    const pass = trustGate(v, allow, flagBool(args, 'fail-open'));
    ctx.out(
      `${v.did}: ${v.verdict}${v.score !== undefined ? ` (${v.score})` : ''}${v.reason !== '' ? ` - ${v.reason}` : ''}`
    );
    ctx.out(pass ? 'Trust check passed.' : `Trust check failed: allowed are ${allow.join(', ')}.`);
    return pass ? 0 : 1;
  } catch (err) {
    ctx.err((err as Error).message);
    return 2;
  }
}

/** `uas ecc profile`: what an ECC context profile would load. Read-only: it turns nothing on. */
function profile(args: ParsedArgs, ctx: CliContext): number {
  const [, action = 'show', arg] = args.positionals;
  const root = rootFor(args, ctx);
  if (root === undefined) {
    ctx.err(NO_ECC);
    return 1;
  }
  const ids = (flag: string): string[] =>
    (flagString(args, flag) ?? '')
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  try {
    if (action === 'show') {
      const p = contextProfile(root, arg);
      ctx.out(`${p.id}: ${p.description}`);
      ctx.out(`load at once: ${p.selection.eager === 'all' ? 'all skills' : p.selection.eager.join(', ')}`);
      ctx.out(`required: ${p.selection.required.join(', ')}`);
      ctx.out(`budget: ${p.budget.tokens} tokens (${p.budget.mode})`);
      return 0;
    }
    if (action === 'preview') {
      const plan = planProfile(contextProfile(root, arg), skillRegistry(root), ids('include'), ids('exclude'));
      const of = (s: string) => plan.entries.filter((e) => e.selection === s);
      ctx.out(
        `${plan.profile.id}: ${of('selected').length} skills load at once, ${of('routed').length} found on demand, ${of('excluded').length} excluded`
      );
      for (const e of of('selected').slice(0, 50)) ctx.out(`  ${e.id}  (${e.reason})`);
      if (of('selected').length > 50) ctx.out(`  … and ${of('selected').length - 50} more`);
      const { tokens, mode } = plan.profile.budget;
      ctx.out(
        `Skill metadata: about ${plan.estimatedTokens} of ${tokens} tokens (${mode}${plan.withinBudget ? '' : ', over'})`
      );
      ctx.out('A preview only: nothing was turned on.');
      return plan.withinBudget || mode !== 'blocking' ? 0 : 1;
    }
    if (action === 'explain' && arg !== undefined) {
      const id = arg.startsWith('skill:') ? arg : `skill:${arg}`;
      const skills = skillRegistry(root);
      const skill = skills.find((s) => s.id === id);
      if (skill === undefined) {
        ctx.err(`Unknown skill: ${id}`);
        return 1;
      }
      const plan = planProfile(
        contextProfile(root, flagString(args, 'profile')),
        skills,
        ids('include'),
        ids('exclude')
      );
      const entry = plan.entries.find((e) => e.id === id)!;
      ctx.out(`${id}: ${skill.description}`);
      ctx.out(`In ${plan.profile.id}: ${entry.selection} (${entry.reason})`);
      if (skill.dependencies.length > 0) ctx.out(`Needs: ${skill.dependencies.join(', ')}`);
      return 0;
    }
  } catch (err) {
    ctx.err((err as Error).message);
    return 1;
  }
  ctx.err(`Usage: ${PROFILE_USAGE}`);
  return 2;
}

/** `uas ecc check`: every ECC schema loads; every ECC data file matches its schema. */
function check(args: ParsedArgs, ctx: CliContext): number {
  const root = rootFor(args, ctx);
  const results = root === undefined ? [] : checkEccData(root);
  if (results.length === 0) {
    ctx.err(NO_ECC);
    return 1;
  }
  let bad = 0;
  for (const r of results) {
    if (r.unsupported.length > 0) {
      bad++;
      ctx.out(`${r.schema}: UAS cannot check keywords ${r.unsupported.join(', ')}`);
      continue;
    }
    if (r.files.length === 0) ctx.out(`${r.schema}: loads (ECC checks no repo file with it)`);
    for (const f of r.files) {
      if (f.errors.length > 0) bad++;
      ctx.out(`${r.schema}: ${f.path} ${f.errors.length === 0 ? 'ok' : `has ${f.errors.length} problems`}`);
      for (const e of f.errors.slice(0, 5)) ctx.out(`  ${e}`);
    }
  }
  ctx.out(bad === 0 ? `All ${results.length} schemas load; every file matches.` : `${bad} problems.`);
  return bad === 0 ? 0 : 1;
}

export const eccCommand: Command = {
  name: 'ecc',
  description: 'use imported ECC content (list/command/workflow/check/profile/trust)',
  usage: USAGE,
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    const [sub, name, ...rest] = args.positionals;
    if (sub === 'check') return check(args, ctx);
    if (sub === 'profile') return profile(args, ctx);
    if (sub === 'trust') return trust(args, ctx);
    const model = flagString(args, 'model');
    const { runtime, close } = runtimeFor(ctx, askOnTerminal);
    try {
      const content = await runtime.inherited();
      if (content === undefined) {
        ctx.err('No ECC content: set "ecc": { "root": "<path to an ECC checkout>" } in ~/.uas/config.json');
        return 1;
      }
      switch (sub) {
        case 'list': {
          if (name === undefined) {
            const root = eccRoot(ctx.config, resolveHomeDir(ctx.config), UAS_VERSION, ctx.cwd);
            const manifest = root === undefined ? undefined : eccManifest(root);
            if (manifest !== undefined) {
              const profile = ctx.config.ecc.hookProfile ?? manifest.hookProfile;
              ctx.out(
                `${manifest.name} ${manifest.version}   hooks ${ctx.config.ecc.hooks ? 'on' : 'off'} (profile ${profile})`
              );
            }
            for (const kind of ECC_KINDS) ctx.out(`${kind.padEnd(9)} ${content.list(kind).length}`);
            return 0;
          }
          if (!(ECC_KINDS as readonly string[]).includes(name)) {
            ctx.err(`Unknown kind "${name}". Kinds: ${ECC_KINDS.join(', ')}`);
            return 2;
          }
          for (const cap of content.list(name as EccKind))
            ctx.out(`${cap.source}:${cap.name}  ${cap.description.slice(0, 100)}`);
          return 0;
        }
        case 'command': {
          if (name === undefined) break;
          const result = await runtime.runTask({
            task: content.command(name, rest.join(' ')),
            ...(model !== undefined ? { model } : {}),
          });
          ctx.out(result.finalText);
          if (result.error !== undefined) ctx.err(`error: ${result.error}`);
          return result.ok ? 0 : 1;
        }
        case 'workflow': {
          if (name === undefined) break;
          const raw = flagString(args, 'args');
          const result = await runtime.runWorkflow(name, raw === undefined ? {} : (JSON.parse(raw) as unknown), {
            ...(model !== undefined ? { model } : {}),
            log: (line) => ctx.err(line),
          });
          ctx.out(JSON.stringify(result, null, 2));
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
