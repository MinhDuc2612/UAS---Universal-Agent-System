/**
 * UAS — `uas feedback` command (CC-018).
 *
 * Prints where to report a problem, give feedback, or ask for a feature. Sends
 * nothing and reads no files. `--json` prints the three links as an object.
 */
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { feedbackCommand } from '../../../src/control/cli/commands/feedback.js';
import { parseArgs, type CliContext } from '../../../src/control/cli/index.js';
import { loadConfig } from '../../../src/infrastructure/config/index.js';

const ISSUES = 'https://github.com/MinhDuc2612/UAS---Universal-Agent-System/issues/new';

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

describe('CC-018: uas feedback', () => {
  let root: string;
  let captured: Captured;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'uas-feedback-'));
    captured = { out: [], err: [] };
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('prints the three links and the last line, exit 0', async () => {
    const code = await feedbackCommand.run(parseArgs([]), ctxFor(root, captured));
    expect(code).toBe(0);
    const text = captured.out.join('\n');
    expect(text).toContain(ISSUES + '?labels=bug');
    expect(text).toContain(ISSUES);
    expect(text).toContain(ISSUES + '?labels=enhancement');
    expect(captured.out[captured.out.length - 1]).toBe(
      'UAS sends nothing and reads no project files. Remove secrets before you post.'
    );
  });

  it('--json prints an object with the three keys', async () => {
    const code = await feedbackCommand.run(parseArgs(['--json']), ctxFor(root, captured));
    expect(code).toBe(0);
    const parsed = JSON.parse(captured.out.join('\n')) as Record<string, string>;
    expect(parsed).toEqual({
      problem: ISSUES + '?labels=bug',
      feedback: ISSUES,
      feature: ISSUES + '?labels=enhancement',
    });
  });
});
