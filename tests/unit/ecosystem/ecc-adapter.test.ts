/**
 * EC-003 — ECC adapter unit tests (synthetic fixture).
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createEccAdapter, eccManifest, kindForSourcePath } from '../../../src/ecosystem/adapters/ecc.js';
import { makeEccFixture } from './fixtures.js';

const VERSION = 'test-commit';

function adapter() {
  return createEccAdapter({ sourceVersion: VERSION, importedBy: 'test' });
}

describe('kindForSourcePath', () => {
  it('maps each ECC path shape to its kind', () => {
    expect(kindForSourcePath('agents/architect.md')).toBe('agent');
    expect(kindForSourcePath('commands/review.md')).toBe('command');
    expect(kindForSourcePath('skills/tdd/SKILL.md')).toBe('skill');
    expect(kindForSourcePath('rules/typescript')).toBe('rule'); // a pack (dir)
    expect(kindForSourcePath('rules/README.md')).toBe('rule'); // the index pack (file)
    expect(kindForSourcePath('hooks/hooks.json#PreToolUse')).toBe('hook');
    expect(kindForSourcePath('workflows/orch-review.workflow.js')).toBe('workflow');
    expect(kindForSourcePath('contexts/dev.md')).toBe('context');
  });

  it('rejects non-capability paths', () => {
    expect(kindForSourcePath('README.md')).toBeUndefined();
    expect(kindForSourcePath('agents/notes.txt')).toBeUndefined();
    expect(kindForSourcePath('skills/tdd/README.md')).toBeUndefined();
    expect(kindForSourcePath('rules/typescript/coding-style.md')).toBeUndefined(); // inside a pack
    expect(kindForSourcePath('hooks/other.json')).toBeUndefined();
    expect(kindForSourcePath('workflows/notes.md')).toBeUndefined();
  });
});

describe('EccAdapter.discover', () => {
  it('discovers one capability per importable unit (7 kinds, 8 units)', async () => {
    const { root } = makeEccFixture();
    const caps = await adapter().discover(root);
    // 1 agent + 1 command + 1 skill + 1 rule + 2 hook events + 1 workflow + 1 context
    expect(caps).toHaveLength(8);
    const byKind = new Map<string, number>();
    for (const c of caps) byKind.set(c.kind, (byKind.get(c.kind) ?? 0) + 1);
    expect(byKind.get('agent')).toBe(1);
    expect(byKind.get('command')).toBe(1);
    expect(byKind.get('skill')).toBe(1);
    expect(byKind.get('rule')).toBe(1);
    expect(byKind.get('hook')).toBe(2);
    expect(byKind.get('workflow')).toBe(1);
    expect(byKind.get('context')).toBe(1);
  });

  it('records full provenance on every capability', async () => {
    const { root } = makeEccFixture();
    const caps = await adapter().discover(root);
    for (const cap of caps) {
      expect(cap.source).toBe('ecc');
      expect(cap.provenance.sourceRepo).toBe('github.com/affaan-m/ECC');
      expect(cap.provenance.sourceVersion).toBe(VERSION);
      expect(cap.provenance.license).toBe('MIT');
      expect(cap.provenance.copyright).toMatch(/Copyright \(c\) 2026 Test Author/);
      expect(cap.provenance.contentHash).toMatch(/^[a-f0-9]{64}$/);
      expect(cap.provenance.sourcePath).toBeTypeOf('string');
      // EC-006: every discovered capability carries a security scan.
      expect(cap.provenance.securityScan).toBeDefined();
      expect(cap.provenance.securityScan?.status).toBe('passed');
    }
  });

  it('parses agent frontmatter into the payload', async () => {
    const { root } = makeEccFixture();
    const caps = await adapter().discover(root);
    const agent = caps.find((c) => c.kind === 'agent');
    expect(agent?.name).toBe('architect');
    expect(agent?.id).toBe('ecc/agent/architect');
    const payload = agent?.payload as { frontmatter: Record<string, unknown>; body: string };
    expect(payload.frontmatter['name']).toBe('architect');
    expect(payload.frontmatter['model']).toBe('opus');
    expect(payload.body).toContain('# Architect');
  });

  it('splits the hooks file into one capability per event', async () => {
    const { root } = makeEccFixture();
    const caps = await adapter().discover(root);
    const hooks = caps.filter((c) => c.kind === 'hook');
    expect(hooks.map((h) => h.name).sort()).toEqual(['PreToolUse', 'SessionStart']);
    const pre = hooks.find((h) => h.name === 'PreToolUse');
    const payload = pre?.payload as { event: string; hooks: unknown[] };
    expect(payload.event).toBe('PreToolUse');
    expect(Array.isArray(payload.hooks)).toBe(true);
  });

  it('derives the name from the file name when frontmatter has none (commands)', async () => {
    const { root } = makeEccFixture();
    const caps = await adapter().discover(root);
    const cmd = caps.find((c) => c.kind === 'command');
    expect(cmd?.name).toBe('review');
    expect(cmd?.id).toBe('ecc/command/review');
  });
});

describe('EccAdapter.importCapability', () => {
  it('imports a single capability by path', async () => {
    const { root } = makeEccFixture();
    const cap = await adapter().importCapability(root, 'agents/architect.md');
    expect(cap.id).toBe('ecc/agent/architect');
    expect(cap.kind).toBe('agent');
    expect(cap.provenance.securityScan?.status).toBe('passed');
  });

  it('throws for a non-capability path', async () => {
    const { root } = makeEccFixture();
    await expect(adapter().importCapability(root, 'README.md')).rejects.toThrow(/Not an ECC capability path/);
  });
});

describe('eccManifest (ECC plugin.json)', () => {
  const dir = (files: Record<string, string>): string => {
    const root = mkdtempSync(join(tmpdir(), 'uas-ecc-manifest-'));
    for (const [rel, text] of Object.entries(files)) {
      mkdirSync(join(root, rel, '..'), { recursive: true });
      writeFileSync(join(root, rel), text);
    }
    return root;
  };

  it('an unknown hook profile is standard; hooks_enabled false is kept', () => {
    const userConfig = { hooks_enabled: { default: false }, hook_profile: { default: 'loud' } };
    const root = dir({ '.claude-plugin/plugin.json': JSON.stringify({ name: 'ecc', version: '9.0.0', userConfig }) });
    expect(eccManifest(root)).toEqual({ name: 'ecc', version: '9.0.0', hooksEnabled: false, hookProfile: 'standard' });
  });

  it('falls back to plugins/ecc/plugin.json; none or broken JSON: undefined', () => {
    expect(eccManifest(dir({ 'plugins/ecc/plugin.json': '{"name":"ecc","version":"1.2.3"}' }))?.version).toBe('1.2.3');
    expect(eccManifest(dir({}))).toBeUndefined();
    expect(eccManifest(dir({ '.claude-plugin/plugin.json': '{nope' }))).toBeUndefined();
  });
});
