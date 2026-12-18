#!/usr/bin/env node
/**
 * UAS — `uas` CLI entry point (CC-001).
 *
 * The executable entry. Parses `process.argv`, dispatches to a command, and
 * sets the process exit code. Build with `npm run compile`, then
 * `node dist/src/control/cli/main.js <command> [args]` or, once linked
 * (`npm link`), `uas <command> [args]`.
 */
import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createCli, defaultCwd, loadCliConfig, type CliContext } from './index.js';
import { loadEnvFile } from '../../infrastructure/config/env-file.js';

export async function main(argv: readonly string[]): Promise<number> {
  const [command, ...rest] = argv;
  for (const warning of loadEnvFile(join(homedir(), '.uas', '.env'))) process.stderr.write(`Warning: ${warning}\n`);
  const cwd = defaultCwd();
  let config;
  try {
    config = loadCliConfig(cwd);
  } catch (err) {
    process.stderr.write(`Failed to load config: ${String(err)}\n`);
    return 1;
  }
  const ctx: CliContext = {
    cwd,
    config,
    globalDir: join(homedir(), '.uas'),
    out: (line) => process.stdout.write(line + '\n'),
    err: (line) => process.stderr.write(line + '\n'),
  };
  const cli = createCli();
  if (command === undefined) {
    process.stdout.write('uas — Universal Agent System CLI\n\nRun `uas <command> --help` for usage.\n');
    return 0;
  }
  return cli.execute(command, rest, ctx);
}

// Run directly when executed as a script (not when imported). Compare real
// paths so symlinked bin links still resolve to this module.
function isDirectRun(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) return false;
  try {
    return realpathSync(entry) === new URL(import.meta.url).pathname;
  } catch {
    return false;
  }
}

if (isDirectRun()) {
  void main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
