/**
 * UAS — `uas doctor` command (CC-001).
 *
 * Report system health: a list of pass/fail checks (see `runDoctorChecks`).
 * Exits 0 when all checks pass, 1 when any fail.
 */
import { runDoctorChecks } from '../../../runtime/doctor.js';
import type { Command, ParsedArgs, CliContext } from '../index.js';

export const doctorCommand: Command = {
  name: 'doctor',
  description: 'report system health',
  usage: 'uas doctor',
  async run(_args: ParsedArgs, ctx: CliContext): Promise<number> {
    const checks = await runDoctorChecks(ctx.config, ctx.cwd);
    for (const check of checks) ctx.out(`${check.ok ? '✓' : '✗'} ${check.name}: ${check.detail}`);
    const allOk = checks.every((c) => c.ok);
    ctx.out('');
    ctx.out(allOk ? 'All checks passed.' : 'Some checks failed.');
    return allOk ? 0 : 1;
  },
};
