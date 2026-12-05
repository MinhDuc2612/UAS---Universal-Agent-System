/**
 * Shared fixture: a minimal synthetic ECC-like source tree written to a temp
 * dir. Lets adapter/importer tests run without depending on the real ECC repo.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export interface FixtureHandle {
  readonly root: string;
}

function write(root: string, rel: string, content: string): void {
  const p = join(root, rel);
  mkdirSync(join(p, '..'), { recursive: true });
  writeFileSync(p, content);
}

/** Create a synthetic ECC checkout with one of each of the 7 kinds. */
export function makeEccFixture(prefix = 'uas-ecc-fixture'): FixtureHandle {
  const root = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });

  write(
    root,
    'LICENSE',
    'MIT License\n\nCopyright (c) 2026 Test Author\n\nPermission is hereby granted, free of charge, to any person...'
  );
  write(
    root,
    'agents/architect.md',
    '---\nname: architect\ndescription: Architecture specialist\ntools: Read, Grep\nmodel: opus\n---\n\n# Architect\n\nYou design systems.'
  );
  write(
    root,
    'commands/review.md',
    '---\ndescription: Review a PR\nargument-hint: "[pr]"\n---\n\n# Review\n\nReview the changes.'
  );
  write(
    root,
    'skills/tdd/SKILL.md',
    '---\nname: tdd\ndescription: Test-driven development\nmetadata:\n  origin: ECC\n---\n\n# TDD\n\nWrite the test first.'
  );
  write(root, 'rules/typescript/coding-style.md', '---\npaths:\n  - "**/*.ts"\n---\n\n# TS Style\n\nUse types.');
  write(
    root,
    'hooks/hooks.json',
    JSON.stringify({
      hooks: {
        PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'command', command: 'echo pre' }] }],
        SessionStart: [{ hooks: [{ type: 'command', command: 'echo start' }] }],
      },
    })
  );
  write(
    root,
    'workflows/orch-review.workflow.js',
    "export const meta = { name: 'orch-review', description: 'Review workflow' };\n"
  );
  write(root, 'contexts/dev.md', '# Development Context\n\nMode: Active development\n');

  return { root };
}

/** Create a synthetic Superpowers tree (SKILL.md files only). */
export function makeSuperpowersFixture(prefix = 'uas-sp-fixture'): FixtureHandle {
  const root = join(tmpdir(), `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(root, { recursive: true });

  write(root, 'LICENSE', 'MIT License\n\nCopyright (c) 2026 Superpowers Author\n');
  write(
    root,
    'skills/testing/SKILL.md',
    '---\nname: testing\ndescription: How to test\n---\n\n# Testing\n\nPrefer unit tests.'
  );
  write(
    root,
    'skills/debugging/SKILL.md',
    '---\nname: debugging\ndescription: How to debug\n---\n\n# Debugging\n\nReproduce first.'
  );
  return { root };
}
