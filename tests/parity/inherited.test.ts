/**
 * SE-001 – SE-007 — inherited ECC content is usable in the UAS runtime.
 *
 * Imports the real ECC checkout (`reference/ECC`, audit commit) and checks,
 * for every kind, that each activatable capability does its job in UAS:
 * agents run (SE-001), commands invoke (SE-002), skills load (SE-003), rule
 * packs apply (SE-004), hooks fire on the right events (SE-005), the workflow
 * runs (SE-006) and the three contexts are selectable (SE-007). Model calls
 * go to a mock provider: no network.
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { CapabilityRegistry } from '../../src/ecosystem/registry.js';
import { importCapabilities } from '../../src/ecosystem/importer.js';
import { createEccAdapter } from '../../src/ecosystem/adapters/ecc.js';
import { InheritedContent } from '../../src/ecosystem/inherited.js';
import { bindEccHooks, type HookCommandRunner } from '../../src/ecosystem/ecc-hooks.js';
import { HooksEngine, HOOK_EVENTS } from '../../src/infrastructure/hooks/index.js';
import { UasConfigSchema } from '../../src/infrastructure/config/index.js';
import { createRuntime, type UasRuntime } from '../../src/runtime/factory.js';
import { createStorage } from '../../src/runtime/storage/index.js';
import type { ChatRequest } from '../../src/intelligence/providers/interface.js';
import { createCli } from '../../src/control/cli/index.js';
import { mockProvider, textResponse } from '../unit/runtime/mock-provider.js';
import { AUDIT_COMMIT, ECC_ROOT, SNAPSHOT_COUNTS } from './ecc-import.js';

/**
 * Capabilities the EC-006 scan blocks at the audit commit. All are docs text
 * (curl-pipe-to-shell install lines, "read a key and call an API" examples, a
 * delete-the-root-folder warning), so a user who reads them can allow them by id.
 */
const SCAN_BLOCKED = [
  'ecc/agent/agent-evaluator',
  'ecc/skill/deployment-patterns',
  'ecc/skill/github-ops',
  'ecc/skill/homelab-wireguard-vpn',
  'ecc/skill/jira-integration',
  'ecc/skill/nutrient-document-processing',
  'ecc/skill/perl-security',
  'ecc/skill/quarkus-verification',
  'ecc/skill/roundhouse-x402',
  'ecc/skill/social-publisher',
  'ecc/skill/tdd-workflow',
];

let registry: CapabilityRegistry;
/** The user reviewed the scan-blocked ones and allowed them. */
let content: InheritedContent;

beforeAll(async () => {
  registry = new CapabilityRegistry();
  await importCapabilities(createEccAdapter({ sourceVersion: AUDIT_COMMIT }), registry, ECC_ROOT);
  content = new InheritedContent(registry, { reviewed: SCAN_BLOCKED });
});

describe('EC-006 gate on inherited content', () => {
  it('refuses exactly the scan-blocked capabilities until the user reviews them', () => {
    const unreviewed = new InheritedContent(registry);
    const refused = registry.list().filter((c) => !unreviewed.has(c.kind, c.id));
    expect(refused.map((c) => c.id).sort()).toEqual(SCAN_BLOCKED);
    expect(() => unreviewed.skill('tdd-workflow')).toThrow(/failed security scan \(pipe-to-shell\)/);
    expect(content.skill('tdd-workflow')).toMatch(/^# Skill: tdd-workflow/);
  });
});

/** Every registered capability of a kind must be activatable, so `list` sees them all. */
function expectAllUsable(kind: 'agent' | 'command' | 'skill' | 'rule' | 'hook' | 'workflow' | 'context'): string[] {
  const names = content.list(kind).map((c) => c.name);
  expect(names).toHaveLength(SNAPSHOT_COUNTS[kind]);
  return names;
}

describe('SE-001 agents', () => {
  it('all 72 agents become run profiles with a prompt and a mapped tool list', () => {
    for (const name of expectAllUsable('agent')) {
      const agent = content.agent(`ecc:${name}`);
      expect(agent.systemPrompt.length, name).toBeGreaterThan(0);
      for (const tool of agent.tools ?? []) expect(['read', 'write', 'edit', 'bash', 'search', 'grep']).toContain(tool);
    }
    expect(content.agent('code-reviewer').tools).toEqual(['read', 'grep', 'search', 'bash']);
  });
});

describe('SE-002 commands', () => {
  it('all 99 commands render to a task prompt with the arguments filled in', () => {
    for (const name of expectAllUsable('command')) {
      const prompt = content.command(name, 'ARG-MARKER');
      expect(prompt, name).toContain('ARG-MARKER');
      expect(prompt).not.toContain('$ARGUMENTS');
    }
  });
});

describe('SE-003 skills', () => {
  it('all 328 skills load as system-prompt text', () => {
    for (const name of expectAllUsable('skill')) {
      const text = content.skill(name);
      expect(text.startsWith(`# Skill: ${name}\n\n`), name).toBe(true);
      expect(text.length).toBeGreaterThan(`# Skill: ${name}\n\n`.length);
    }
  });
});

describe('SE-004 rules', () => {
  it('all 23 rule packs apply as system-prompt text', () => {
    const names = expectAllUsable('rule');
    const text = content.rules(names);
    for (const name of names) expect(text).toContain(`# Rules: ${name}`);
  });
});

describe('SE-005 hooks', () => {
  it('the 8 ECC hook events bind and fire on the matching UAS events', async () => {
    const events = expectAllUsable('hook');
    expect([...events].sort()).toEqual(
      [
        'PostToolUse',
        'PostToolUseFailure',
        'PreCompact',
        'PreToolUse',
        'SessionEnd',
        'SessionStart',
        'Stop',
        'UserPromptSubmit',
      ].sort()
    );
    const seen: string[] = [];
    const runner: HookCommandRunner = async (_command, { stdin }) => {
      seen.push((JSON.parse(stdin) as { hook_event_name: string }).hook_event_name);
      return { exitCode: 0, stdout: '', stderr: '' };
    };
    const engine = new HooksEngine();
    const ids = bindEccHooks(engine, content.list('hook'), { pluginRoot: ECC_ROOT, cwd: ECC_ROOT, runner });
    expect(ids.length).toBe(28); // every command hook in hooks.json @ audit commit

    for (const event of HOOK_EVENTS) {
      if (event === 'PreToolUse' || event === 'PostToolUse') continue;
      await engine.emit(event, {});
    }
    await engine.emit('PreToolUse', { tool: 'bash', input: { command: 'ls' } });
    await engine.emit('PostToolUse', { tool: 'bash', input: {}, result: { ok: true, output: '' } });
    await engine.emit('PostToolUse', { tool: 'bash', input: {}, result: { ok: false, output: '', error: 'x' } });
    await new Promise((r) => setTimeout(r, 0)); // let async hooks start

    for (const event of events.filter((e) => e !== 'PostToolUseFailure')) expect(seen, event).toContain(event);
    // PostToolUseFailure hooks match only MCP tools and Skill: a failed bash call must not fire them.
    expect(seen).not.toContain('PostToolUseFailure');
    await engine.emit('PostToolUse', { tool: 'mcp__x__y', input: {}, result: { ok: false, output: '', error: 'x' } });
    expect(seen).toContain('PostToolUseFailure');
  });
});

describe('SE-007 contexts', () => {
  it('dev, research and review are imported and selectable', () => {
    expect([...expectAllUsable('context')].sort()).toEqual(['dev', 'research', 'review']);
    for (const name of ['dev', 'research', 'review'] as const) expect(content.context(name)).toMatch(/\S/);
  });
});

describe('SE-001/003/004/006/007 through the runtime', () => {
  let root: string;
  let runtime: UasRuntime;
  const requests: ChatRequest[] = [];
  const system = (r: ChatRequest): string => {
    const block = r.messages[0]?.content[0];
    return block?.type === 'text' ? block.text : '';
  };

  beforeAll(() => {
    root = mkdtempSync(join(tmpdir(), 'uas-inherited-'));
    const replies = Array.from({ length: 20 }, () => textResponse('{"verdict":"APPROVE","findings":[]}'));
    runtime = createRuntime({
      provider: mockProvider({ responses: replies, onCall: (r) => requests.push(r) }),
      cwd: root,
      config: UasConfigSchema.parse({
        ecc: { root: ECC_ROOT, reviewed: ['ecc/skill/tdd-workflow'] },
        storage: { backend: 'memory' },
      }),
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory'),
    });
  });
  afterAll(() => {
    runtime.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('runs an imported agent with its prompt and only its tools (SE-001)', async () => {
    requests.length = 0;
    const result = await runtime.runTask({ task: 'review this', agent: 'ecc:code-reviewer', model: 'm' });
    expect(result.ok).toBe(true);
    expect(system(requests[0]!)).toBe((await runtime.inherited())!.agent('code-reviewer').systemPrompt);
    expect(requests[0]!.tools?.map((t) => t.name).sort()).toEqual(['bash', 'grep', 'read', 'search']);
  });

  it('selects an imported context and applies rules + skills (SE-003/004/007)', async () => {
    requests.length = 0;
    await runtime.runTask({
      task: 'go',
      model: 'm',
      profile: 'research',
      rules: ['ecc:common'],
      skills: ['ecc:tdd-workflow'],
    });
    const prompt = system(requests[0]!);
    expect(prompt.startsWith((await runtime.inherited())!.context('research')!)).toBe(true);
    expect(prompt).toContain('# Rules: common');
    expect(prompt).toContain('# Skill: tdd-workflow');
  });

  it('runs the orch-review workflow end to end on its reviewer agents (SE-006)', async () => {
    requests.length = 0;
    const result = (await runtime.runWorkflow(
      'ecc:orch-review',
      { diff: 'diff --git a/x.ts b/x.ts\n+const a = 1;\n', language: 'typescript', changedFiles: ['x.ts'] },
      { model: 'm' }
    )) as { verdict: string; incomplete: boolean };
    expect(result.verdict).toBe('APPROVE');
    expect(result.incomplete).toBe(false);
    // the quality + typescript reviewers ran as the imported ECC agents
    const prompts = requests.map(system);
    const inherited = (await runtime.inherited())!;
    expect(prompts).toContain(inherited.agent('ecc:typescript-reviewer').systemPrompt);
    expect(prompts).toContain(inherited.agent('ecc:code-reviewer').systemPrompt);
  });

  it('drives it from the CLI: uas ecc list / command, uas run --agent (SE-001/002)', async () => {
    const out: string[] = [];
    const err: string[] = [];
    const ctx = {
      cwd: root,
      config: runtime.config,
      out: (l: string) => out.push(l),
      err: (l: string) => err.push(l),
      runtime,
    };
    const cli = createCli();
    expect(await cli.execute('ecc', ['list'], ctx)).toBe(0);
    // usable only: this runtime reviewed tdd-workflow, not agent-evaluator (still scan-blocked)
    expect(out).toContain('agent     71');
    expect(out).toContain('skill     319');
    expect(out).toContain('workflow  1');

    requests.length = 0;
    expect(await cli.execute('ecc', ['command', 'plan', 'add', 'a', 'login', 'page'], ctx)).toBe(0);
    expect(JSON.stringify(requests[0]!.messages)).toContain('add a login page');

    requests.length = 0;
    expect(await cli.execute('run', ['check it', '--agent', 'ecc:code-reviewer', '--model', 'm'], ctx)).toBe(0);
    expect(requests[0]!.tools?.map((t) => t.name).sort()).toEqual(['bash', 'grep', 'read', 'search']);
    expect(await cli.execute('run', ['x', '--profile', 'nope'], ctx)).toBe(2);
  });

  it('refuses an unknown agent and explains a missing ECC root', async () => {
    await expect(runtime.runTask({ task: 'x', agent: 'ecc:nope', model: 'm' })).rejects.toThrow(/Unknown agent/);
    const bare = createRuntime({
      provider: mockProvider({ responses: [] }),
      cwd: root,
      config: UasConfigSchema.parse({ storage: { backend: 'memory' } }),
      storage: createStorage({ backend: 'memory' }),
      memoryRoot: join(root, 'memory2'),
    });
    await expect(bare.runWorkflow('orch-review', {})).rejects.toThrow(/ecc.*root/);
    bare.close();
  });
});
