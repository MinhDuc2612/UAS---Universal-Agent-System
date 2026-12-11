/**
 * EC-010 — Superpowers adapter unit tests (synthetic fixture).
 */
import { cpSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { createSuperpowersAdapter } from '../../../src/ecosystem/adapters/superpowers.js';
import { makeSuperpowersFixture } from './fixtures.js';

const VERSION = 'sp-commit';

function adapter() {
  return createSuperpowersAdapter({ sourceVersion: VERSION, importedBy: 'test' });
}

describe('SuperpowersAdapter', () => {
  it('discovers every SKILL.md under the root', async () => {
    const { root } = makeSuperpowersFixture();
    const caps = await adapter().discover(root);
    expect(caps.map((c) => c.name).sort()).toEqual(['debugging', 'testing']);
    for (const cap of caps) {
      expect(cap.kind).toBe('skill');
      expect(cap.source).toBe('superpowers');
      expect(cap.id).toMatch(/^superpowers\/skill\//);
      expect(cap.provenance.license).toBe('MIT');
      expect(cap.provenance.sourceVersion).toBe(VERSION);
      expect(cap.provenance.securityScan?.status).toBe('passed');
    }
  });

  it('works for another source of SKILL.md files, without copies in hidden folders', async () => {
    const { root } = makeSuperpowersFixture();
    cpSync(join(root, 'skills'), join(root, '.copy/skills'), { recursive: true });
    const other = createSuperpowersAdapter({
      sourceId: 'other',
      name: 'Other',
      include: (path) => path.includes('testing'),
    });
    expect(other).toMatchObject({ id: 'other', name: 'Other' });
    const caps = await other.discover(root);
    expect(caps.map((c) => c.id)).toEqual(['other/skill/testing']);
    expect(caps[0]?.source).toBe('other');
  });

  it('imports a single skill by path', async () => {
    const { root } = makeSuperpowersFixture();
    const cap = await adapter().importCapability(root, 'skills/testing/SKILL.md');
    expect(cap.name).toBe('testing');
    expect(cap.description).toBe('How to test');
    const payload = cap.payload as { frontmatter: Record<string, unknown>; body: string };
    expect(payload.frontmatter['name']).toBe('testing');
    expect(payload.body).toContain('# Testing');
  });

  it('is SKILL.md-compatible: same format the ECC skill adapter reads', async () => {
    const { root } = makeSuperpowersFixture();
    const caps = await adapter().discover(root);
    // The payload shape matches the ECC skill adapter (frontmatter + body).
    const payload = caps[0]?.payload as { frontmatter?: unknown; body?: unknown };
    expect(payload).toHaveProperty('frontmatter');
    expect(payload).toHaveProperty('body');
  });
});
