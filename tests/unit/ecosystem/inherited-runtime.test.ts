/**
 * SE-005 / SE-006 units: ECC hook semantics on the UAS hooks engine, the
 * hooked executor, the workflow concurrency limiter and JSON reply parsing.
 */
import { describe, expect, it } from 'vitest';
import { tmpdir } from 'node:os';
import type { Capability } from '../../../src/ecosystem/adapters/interface.js';
import { bindEccHooks, matchesTool, shellHookRunner } from '../../../src/ecosystem/ecc-hooks.js';
import { limiter, parseJsonReply, runWorkflow } from '../../../src/ecosystem/workflow-runner.js';
import { renderCommand, uasTools } from '../../../src/ecosystem/inherited.js';
import { HooksEngine } from '../../../src/infrastructure/hooks/index.js';
import { HookedExecutor } from '../../../src/infrastructure/hooks/hooked-executor.js';
import type { Executor } from '../../../src/runtime/tool-executor.js';

function hookCap(event: string, matcher: string, command: string): Capability {
  return {
    id: `ecc/hook/${event}`,
    name: event,
    kind: 'hook',
    source: 'ecc',
    description: '',
    languages: ['json'],
    payload: { event, hooks: [{ matcher, hooks: [{ type: 'command', command }] }] },
    registeredAt: '',
    provenance: {
      sourceRepo: 'x',
      sourceVersion: 'x',
      sourcePath: 'hooks/hooks.json',
      license: 'MIT',
      copyright: '',
      importedAt: '',
      importedBy: 'test',
      dependencies: [],
      contentHash: 'x',
      securityScan: { status: 'passed', scannedAt: '', findings: [] },
    },
  };
}

function fakeExecutor(ran: string[]): Executor {
  return {
    definitions: () => [],
    execute: async (name) => {
      ran.push(name);
      return { ok: true, output: 'done' };
    },
  };
}

describe('ECC hooks on the UAS engine (SE-005)', () => {
  it('a real PreToolUse hook that exits 2 blocks the tool, and gets the event on stdin', async () => {
    const engine = new HooksEngine();
    // Reads the stdin JSON, refuses Bash with the command in the reason.
    const command = `node -e "let d='';process.stdin.on('data',c=>d+=c).on('end',()=>{const e=JSON.parse(d);process.stderr.write(e.tool_name+':'+e.tool_input.command);process.exit(2)})"`;
    bindEccHooks(engine, [hookCap('PreToolUse', 'Bash', command)], { pluginRoot: tmpdir(), cwd: tmpdir() });
    const ran: string[] = [];
    const exec = new HookedExecutor(fakeExecutor(ran), engine);

    const blocked = await exec.execute('bash', { command: 'ls -la' });
    expect(blocked).toEqual({ ok: false, output: '', error: 'Blocked by a PreToolUse hook: Bash:ls -la' });
    expect(ran).toEqual([]); // the tool never ran

    const other = await exec.execute('read', { path: 'a' }); // matcher is Bash only
    expect(other.ok).toBe(true);
    expect(ran).toEqual(['read']);
  });

  it('hooks get ECC_HOOK_PROFILE (ECC plugin manifest hook_profile)', async () => {
    const engine = new HooksEngine();
    const envs: Record<string, string>[] = [];
    bindEccHooks(engine, [hookCap('PreToolUse', '.*', 'true')], {
      pluginRoot: tmpdir(),
      cwd: tmpdir(),
      hookProfile: 'strict',
      runner: async (_cmd, { env }) => {
        envs.push(env);
        return { exitCode: 0, stdout: '', stderr: '' };
      },
    });
    await new HookedExecutor(fakeExecutor([]), engine).execute('bash', { command: 'ls' });
    expect(envs[0]).toMatchObject({ ECC_HOOK_PROFILE: 'strict', CLAUDE_PLUGIN_ROOT: tmpdir() });
  });

  it('a non-zero exit other than 2 is a recorded failure, not a block', async () => {
    const engine = new HooksEngine();
    bindEccHooks(engine, [hookCap('PreToolUse', '.*', 'exit 1')], {
      pluginRoot: tmpdir(),
      cwd: tmpdir(),
      runner: shellHookRunner,
    });
    const ran: string[] = [];
    const result = await new HookedExecutor(fakeExecutor(ran), engine).execute('bash', { command: 'ls' });
    expect(result.ok).toBe(true);
    expect(ran).toEqual(['bash']);
  });

  it('PostToolUseFailure fires only for failed calls, PostToolUse only for good ones', async () => {
    const engine = new HooksEngine();
    const seen: string[] = [];
    const runner = async (cmd: string): Promise<{ exitCode: number; stdout: string; stderr: string }> => {
      seen.push(cmd);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    bindEccHooks(engine, [hookCap('PostToolUse', '*', 'ok'), hookCap('PostToolUseFailure', '*', 'failed')], {
      pluginRoot: tmpdir(),
      cwd: tmpdir(),
      runner,
    });
    await engine.emit('PostToolUse', { tool: 'bash', input: {}, result: { ok: true, output: '' } });
    await engine.emit('PostToolUse', { tool: 'bash', input: {}, result: { ok: false, output: '', error: 'e' } });
    expect(seen).toEqual(['ok', 'failed']);
  });

  it('matches tools the way Claude Code does', () => {
    expect(matchesTool('Edit|Write', 'Write')).toBe(true);
    expect(matchesTool('Edit|Write', 'NotebookEdit')).toBe(false); // plain list = exact names
    expect(matchesTool('^mcp__', 'mcp__fs__read')).toBe(true);
    expect(matchesTool('.*', 'Bash')).toBe(true);
    expect(matchesTool(undefined, 'Bash')).toBe(true);
    expect(matchesTool('(', 'Bash')).toBe(false); // bad regex never matches
  });
});

describe('inherited agents and commands (SE-001, SE-002)', () => {
  it('maps Claude Code tool names and fills $ARGUMENTS', () => {
    expect(uasTools('Read, Grep, Glob, Bash, WebFetch')).toEqual(['read', 'grep', 'search', 'bash']);
    expect(uasTools(['Edit', 'MultiEdit'])).toEqual(['edit']);
    expect(uasTools(undefined)).toBeUndefined();
    expect(renderCommand('Plan: $ARGUMENTS. Again: $ARGUMENTS', 'x')).toBe('Plan: x. Again: x');
    expect(renderCommand('Plan it', 'x')).toBe('Plan it\n\nArguments: x');
    expect(renderCommand('Plan it', '')).toBe('Plan it');
  });
});

describe('workflow runner (SE-006)', () => {
  it('never runs more than `max` at once', async () => {
    const limit = limiter(2);
    let active = 0;
    let peak = 0;
    const task = (): Promise<void> =>
      limit(async () => {
        active++;
        peak = Math.max(peak, active);
        await new Promise((r) => setTimeout(r, 5));
        active--;
      });
    await Promise.all(Array.from({ length: 7 }, task));
    expect(peak).toBe(2);
  });

  it('runs a script with args, agent, parallel, log and a top-level return', async () => {
    const source = `export const meta = { name: 'demo' };
const out = await parallel(args.items.map((x) => () => agent('do ' + x, { agentType: 'ecc:a' })));
log('n=' + out.length);
return { out };`;
    const logs: string[] = [];
    const result = await runWorkflow(
      source,
      { items: ['a', 'b'] },
      { agent: async (prompt, o) => `${o.agentType}:${prompt}`, log: (m) => logs.push(m) }
    );
    expect(result).toEqual({ out: ['ecc:a:do a', 'ecc:a:do b'] });
    expect(logs).toEqual(['n=2']);
  });

  it('gives the script no require or process', async () => {
    await expect(runWorkflow('return typeof require + typeof process;', {}, { agent: async () => null })).resolves.toBe(
      'undefinedundefined'
    );
  });

  it('parses a JSON reply, fenced or bare', () => {
    expect(parseJsonReply('{"a":1}')).toEqual({ a: 1 });
    expect(parseJsonReply('Here:\n```json\n{"a":2}\n```')).toEqual({ a: 2 });
    expect(parseJsonReply('result {"a":3} done')).toEqual({ a: 3 });
    expect(parseJsonReply('no json')).toBeUndefined();
  });
});
