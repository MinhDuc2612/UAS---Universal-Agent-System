/**
 * EC-009 — gstack adapter unit tests (synthetic fixture).
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createGstackAdapter } from '../../../src/ecosystem/adapters/gstack.js';

function makeGstackFixture(): string {
  const root = join(tmpdir(), `uas-gstack-fixture-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  const write = (rel: string, content: string): void => {
    const p = join(root, rel);
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, content);
  };

  write('LICENSE', 'MIT License\n\nCopyright (c) 2026 gstack Author\n');
  write('SKILL.md', '---\nname: gstack\ndescription: gstack\n---\n\n# gstack\n');
  write('review/SKILL.md', '---\nname: review\ndescription: Review\n---\n\n# Review\n');
  // A deeper copy: must not be imported.
  write('capy/skill/gstack/SKILL.md', '---\nname: gstack\ndescription: copy\n---\n\n# copy\n');
  return root;
}

describe('createGstackAdapter', () => {
  it('imports the top-level skill and one folder deep, skipping deeper copies', async () => {
    const root = makeGstackFixture();
    const caps = await createGstackAdapter({ sourceVersion: 'gs-commit' }).discover(root);
    expect(caps.map((c) => c.id).sort()).toEqual(['gstack/skill/gstack', 'gstack/skill/review']);
    for (const cap of caps) {
      expect(cap.kind).toBe('skill');
      expect(cap.source).toBe('gstack');
      expect(cap.provenance.license).toBe('MIT');
      expect(cap.provenance.sourceRepo).toBe('github.com/garrytan/gstack');
      expect(cap.provenance.securityScan?.status).toBe('passed');
    }
  });

  it('imports a single skill by path', async () => {
    const root = makeGstackFixture();
    const cap = await createGstackAdapter().importCapability(root, 'review/SKILL.md');
    expect(cap.id).toBe('gstack/skill/review');
    expect(cap.name).toBe('review');
  });
});
