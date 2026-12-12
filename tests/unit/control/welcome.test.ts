/**
 * UAS — `uas welcome` command (CC-019).
 *
 * Prints the version and the first three commands. `--action` picks the
 * heading; an unknown action exits 2. `--json` prints an object.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { welcomeCommand } from '../../../src/control/cli/commands/welcome.js';
import { parseArgs, type CliContext } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';
import { UAS_VERSION } from '../../../src/runtime/factory.js';

interface Captured {
  out: string[];
  err: string[];
}

function ctxFor(root: string, captured: Captured): CliContext {
  return {
    cwd: root,
    config: loadConfig({ cwd: root }),
    out: (line) => captured.out.push(line),
    err: (line) => captured.err.push(line),
  };
}

describe('CC-019: uas welcome', () => {
  let root: string;
  let captured: Captured;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-welcome-'));
    captured = { out: [], err: [] };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('prints the version and the first three commands, exit 0', async () => {
    const code = await welcomeCommand.run(parseArgs([]), ctxFor(root, captured));
    expect(code).toBe(0);
    const text = captured.out.join('\n');
    expect(text).toContain('UAS is installed');
    expect(text).toContain(`UAS ${UAS_VERSION}`);
    expect(text).toContain('uas run "your task"');
    expect(text).toContain('uas status');
    expect(text).toContain('uas feedback');
    expect(captured.out[captured.out.length - 1]).toBe('Run `uas run "your task"` to start.');
  });

  it('honors --action for the heading', async () => {
    const code = await welcomeCommand.run(parseArgs(['--action', 'updated']), ctxFor(root, captured));
    expect(code).toBe(0);
    expect(captured.out[0]).toBe('UAS is updated');
  });

  it('rejects an unknown --action with exit 2', async () => {
    const code = await welcomeCommand.run(parseArgs(['--action', 'bogus']), ctxFor(root, captured));
    expect(code).toBe(2);
    expect(captured.err.join('\n')).toContain('Unknown --action');
  });

  it('--json prints an object with version, action, and commands', async () => {
    const code = await welcomeCommand.run(parseArgs(['--action', 'configured', '--json']), ctxFor(root, captured));
    expect(code).toBe(0);
    const parsed = JSON.parse(captured.out.join('\n')) as {
      version: string;
      action: string;
      commands: string[];
    };
    expect(parsed.version).toBe(UAS_VERSION);
    expect(parsed.action).toBe('configured');
    expect(parsed.commands).toEqual(['uas run "your task"', 'uas status', 'uas feedback']);
  });
});
