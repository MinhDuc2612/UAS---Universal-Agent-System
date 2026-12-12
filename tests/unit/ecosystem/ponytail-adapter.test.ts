/**
 * EC-011 — Ponytail adapter unit tests (synthetic fixture).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPonytailAdapter } from '../../../src/ecosystem/adapters/ponytail.js';
import { InheritedContent } from '../../../src/ecosystem/inherited.js';
import { CapabilityRegistry } from '../../../src/ecosystem/registry.js';

function makePonytailFixture(): string {
  const root = join(tmpdir(), `uas-ponytail-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const write = (rel: string, content: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  };

  write('LICENSE', 'MIT License\n\nCopyright (c) 2026 Ponytail Author\n');
  write('skills/ponytail/SKILL.md', '---\nname: ponytail\ndescription: Lazy senior dev mode\n---\n\n# Ponytail\n');
  // A hidden-folder copy: must not be imported.
  write('.openclaw/skills/ponytail/SKILL.md', '---\nname: ponytail\ndescription: copy\n---\n\n# copy\n');
  // A good command: {{args}} and an escaped quote.
  write(
    'commands/ponytail.toml',
    'description = "Switch ponytail intensity level"\nprompt = "Switch to ponytail {{args}} mode. \\"quoted\\""\n'
  );
  // A command without a prompt: must be skipped.
  write('commands/broken.toml', 'description = "No prompt here"\n');
  return root;
}

describe('createPonytailAdapter', () => {
  it('imports skills and commands, skipping hidden copies and prompt-less commands', async () => {
    const root = makePonytailFixture();
    const caps = await createPonytailAdapter({ sourceVersion: 'pt-commit' }).discover(root);
    const ids = caps.map((c) => c.id).sort();
    expect(ids).toEqual(['ponytail/command/ponytail', 'ponytail/skill/ponytail']);

    const skill = caps.find((c) => c.kind === 'skill');
    expect(skill?.name).toBe('ponytail');
    expect(skill?.provenance.sourceRepo).toBe('github.com/DietrichGebert/ponytail');
    expect(skill?.provenance.license).toBe('MIT');

    const command = caps.find((c) => c.kind === 'command');
    expect(command?.name).toBe('ponytail');
    expect(command?.provenance.sourceVersion).toBe('pt-commit');
    expect((command?.payload as { body: string }).body).toContain('$ARGUMENTS');
    expect((command?.payload as { body: string }).body).not.toContain('{{args}}');
    expect((command?.payload as { body: string }).body).toContain('"quoted"');
  });

  it('fills $ARGUMENTS when a command is rendered', async () => {
    const root = makePonytailFixture();
    const adapter = createPonytailAdapter({ sourceVersion: 'pt-commit' });
    const registry = new CapabilityRegistry();
    for (const cap of await adapter.discover(root)) registry.register(cap);

    const text = new InheritedContent(registry).command('ponytail:ponytail', 'lite');
    expect(text).toContain('lite');
    expect(text).not.toContain('{{args}}');
    expect(text).not.toContain('$ARGUMENTS');
  });

  it('throws when a command has no prompt', async () => {
    const root = makePonytailFixture();
    await expect(createPonytailAdapter().importCapability(root, 'commands/broken.toml')).rejects.toThrow(/no prompt/);
  });
});
