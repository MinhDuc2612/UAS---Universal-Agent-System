/**
 * UAS — `uas doctor` command (CC-001).
 *
 * Report system health: a list of pass/fail checks (see `runDoctorChecks`).
 * Exits 0 when all checks pass, 1 when any fail.
 */
import { runDoctorChecks } from '../../../runtime/doctor.js';
import { moveConfigKeysToEnv } from '../../../runtime/provider-settings.js';
import { resolveHomeDir } from '../../../runtime/factory.js';
import { flagBool, type Command, type ParsedArgs, type CliContext } from '../index.js';

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'report system health',
  usage: 'uas doctor [--fix]',
  async run(args: ParsedArgs, ctx: CliContext): Promise<number> {
    if (flagBool(args, 'fix')) {
      const result = moveConfigKeysToEnv(ctx.globalDir ?? resolveHomeDir(ctx.config), ctx.config);
      ctx.out(
        `Moved ${result.moved.length} provider key(s) to ~/.uas/.env${result.moved.length > 0 ? ` (${result.moved.join(', ')})` : ''}.`
      );
      if (result.kept.length > 0)
        ctx.out(
          `Kept ${result.kept.length} key(s) in config.json to avoid overwriting a different .env value (${result.kept.join(', ')}).`
        );
    }
    const checks = await runDoctorChecks(ctx.config, ctx.cwd, {
      ...(ctx.globalDir !== undefined ? { globalDir: ctx.globalDir } : {}),
    });
    for (const check of checks) ctx.out(`${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`);
    const allOk = checks.every((c) => c.ok);
    ctx.out('');
    ctx.out(allOk ? 'All checks passed.' : 'Some checks failed.');
    return allOk ? 0 : 1;
  },
};
